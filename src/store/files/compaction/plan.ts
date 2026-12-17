import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { canonicalJson } from "../../eventCodec.ts";
import { verifiedSenderEvent } from "../../messages/decisions.ts";
import { derivedId } from "../../messages/notices.ts";
import {
  COORDINATION_STORE_ROLE,
  DELIVERY_KIT_ROLE,
  systemSender,
} from "../../sessions/identity.ts";
import { GENESIS, type JournalHead, type Json, type StoredEvent, StoreError } from "../../types.ts";
import {
  type LegacyHandledDuplicate,
  verifiedLegacyHandledDuplicate,
} from "./legacyHandledDuplicate.ts";
import { runnerNoticeVerifier } from "./runnerNotices.ts";

/** The minimum per-source window: recent closed originals per recipient and routine events. */
export const HISTORY_WINDOW = 100;

/** Link kinds that name another message original and carry protection to it. */
export const MESSAGE_LINK_KINDS: ReadonlySet<unknown> = new Set(["message", "msg", "reply"]);

/** Historical outgoing source links are dependencies in a batch archive qualification. */
export function historyMessageLink(kind: unknown, ref: unknown, archival: boolean): boolean {
  return MESSAGE_LINK_KINDS.has(kind) || (archival && kind === "source" && isCanonicalUuid(ref));
}

export interface CompactionScope {
  readonly registeredRoles: ReadonlySet<string>;
  readonly registeredGames: ReadonlySet<string>;
  readonly registryRevision: number;
  /** Recent message bodies to retain. Zero opts into proved lifecycle retention. */
  readonly messageWindow?: number;
  /** Proof bound into a policy checkpoint before the writer fence is committed. */
  readonly policyEvidenceDigest?: string;
  /** Exact one-time cohort entries authorised to waive the legacy COMPLETE token heuristic. */
  readonly legacyCompleteTokenMessageIds?: ReadonlySet<string>;
  readonly legacyHandledDuplicates?: ReadonlyMap<string, LegacyHandledDuplicate>;
  readonly legacyArchiveMessageIds?: ReadonlySet<string>;
  /** In-process qualification only. Each exact candidate has independently checked evidence. */
  readonly verifiedEvidence?: {
    readonly head: JournalHead;
    readonly registryRevision: number;
    /** Exact owner-approved replacements, with current references and delivery state reconciled. */
    readonly messageIds: ReadonlySet<string>;
    /** Exact events covered by the verified state, cursors, keys and evidence checkpoint. */
    readonly routineEventSequences: ReadonlySet<number>;
  };
}

interface Tally {
  count: number;
  bodyBytes: number;
  payloadBytes: number;
  journalBytes: number;
  metadataBytes: number;
}

type StreamKind = "messages" | "routine" | "other";

type Reason =
  | "already-compacted"
  | "within-window"
  | "open-message"
  | "ownership-unverified"
  | "close-sequence-unavailable"
  | "delivery-unresolved"
  | "collection-unverified"
  | "message-lifecycle-unverified"
  | "supersession-unverified"
  | "open-message-reference"
  | "operational-body-reference"
  | "replacement-unverified"
  | "session-cwd-absent"
  | "checkpoint-unverified"
  | "routine-source-unverified"
  | "protected-event-kind";

export type MessageCompactionObserver = (
  event: StoredEvent,
  reason: Reason | null,
  close: StoredEvent | undefined,
  reasonBeforeReduction: Reason | null,
  verifiedGenerated: boolean,
) => void;

interface Stream {
  readonly kind: StreamKind;
  readonly source: string;
  readonly total: Tally;
  readonly outsideWindow: Tally;
  readonly eligible: Tally;
  readonly protected: readonly ({ readonly reason: Reason } & Tally)[];
}

interface CompactionPlan {
  readonly schema: 1;
  readonly kind: "file-compaction-plan";
  readonly head: JournalHead;
  readonly registryRevision: number;
  readonly window: number;
  readonly streams: readonly Stream[];
  /** The plan measures canonical UTF-8 objects, not reclaimable physical space. */
  readonly diskSavingsBytes: null;
}

interface Message {
  readonly original: StoredEvent;
  collected: boolean;
  close: StoredEvent | undefined;
  invalidClose: boolean;
}

function zero(): Tally {
  return { bodyBytes: 0, count: 0, journalBytes: 0, metadataBytes: 0, payloadBytes: 0 };
}

function add(tally: Tally, bytes: Tally): void {
  tally.count += bytes.count;
  tally.bodyBytes += bytes.bodyBytes;
  tally.payloadBytes += bytes.payloadBytes;
  tally.journalBytes += bytes.journalBytes;
  tally.metadataBytes += bytes.metadataBytes;
}

function text(value: Json | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function terminal(state: Json | undefined): boolean {
  return state === "handled" || state === "superseded";
}

function boundRole(event: StoredEvent, role: Json | undefined): boolean {
  return (
    event.actor.role === role &&
    isCanonicalUuid(event.actor.nativeId) &&
    event.actor.worker === undefined
  );
}

function generatedByRunner(event: StoredEvent): boolean {
  return (
    event.actor.role === DELIVERY_KIT_ROLE &&
    event.actor.nativeId === null &&
    event.actor.worker === undefined
  );
}

function generatedReview(
  original: StoredEvent,
  review: StoredEvent | null | undefined,
  games: ReadonlySet<string>,
): boolean {
  if (
    review == null ||
    original.kind !== "msg.sent" ||
    !generatedByRunner(original) ||
    !generatedByRunner(review) ||
    original.payload.from !== DELIVERY_KIT_ROLE ||
    review.seq <= original.seq
  ) {
    return false;
  }
  const { appId: game, counts, exceptions, open, recipient, result, slot } = review.payload;
  if (
    typeof game !== "string" ||
    !games.has(game) ||
    typeof slot !== "number" ||
    !Number.isSafeInteger(slot) ||
    slot < 0 ||
    review.key !== `review.brief:${game}:${slot}` ||
    recipient !== original.payload.to ||
    !isRecord(counts) ||
    !Array.isArray(exceptions) ||
    !Array.isArray(open) ||
    !isRecord(result) ||
    result.status !== "delivered"
  ) {
    return false;
  }
  const id = derivedId("review-brief", game, slot);
  return original.payload.id === id && original.key === `msg.sent:${id}`;
}

function ownerClosed(id: string, message: Message): boolean {
  const { close, invalidClose, original } = message;
  return (
    close?.kind === "msg.closed" &&
    !invalidClose &&
    close.key === `msg.closed:${id}` &&
    boundRole(close, original.payload.to)
  );
}

/** The recipient names an existing authenticated successor. Cycles cannot carry intent. */
function verifiedSupersessions(
  messages: ReadonlyMap<string, Message>,
  authenticated: ReadonlySet<string>,
): ReadonlyMap<string, boolean> {
  const checked = new Map<string, boolean>();
  for (const [id, message] of messages) {
    if (checked.has(id) || message.close?.payload.state !== "superseded") {
      continue;
    }
    const chain = new Set<string>();
    let next = id;
    let verified = false;
    // An open or handled successor has an identity independent of this supersession chain.
    while (!chain.has(next)) {
      const prior = checked.get(next);
      if (prior !== undefined) {
        verified = prior;
        break;
      }
      const entry = messages.get(next)!;
      if (entry.close?.payload.state !== "superseded") {
        verified = true;
        break;
      }
      chain.add(next);
      const ref = text(entry.close.payload.supersededBy);
      const successor = ref === null ? undefined : messages.get(ref);
      if (
        !ownerClosed(next, entry) ||
        !authenticated.has(next) ||
        ref === null ||
        successor === undefined ||
        !authenticated.has(ref) ||
        successor.invalidClose ||
        successor.original.seq >= entry.close.seq
      ) {
        break;
      }
      next = ref;
    }
    for (const visited of chain) {
      checked.set(visited, verified);
    }
  }
  return checked;
}

/** Old delivery messages used COMPLETE in their bodies before canonical bus records. */
export function hasLegacyCompleteToken(event: StoredEvent): boolean {
  return (
    event.kind === "msg.imported" &&
    event.payload.legacy != null &&
    /\bcomplete\b/i.test(text(event.payload.body) ?? "")
  );
}

function routineSource(scope: CompactionScope, event: StoredEvent): string | null {
  const { actor, kind, payload } = event;
  if (
    kind === "session.started" &&
    typeof actor.role === "string" &&
    scope.registeredRoles.has(actor.role) &&
    actor.role === payload.role &&
    typeof actor.nativeId === "string" &&
    actor.nativeId === payload.nativeId
  ) {
    return `session:${actor.role}`;
  }
  const game = text(payload.appId);
  return kind === "bus.event" &&
    game !== null &&
    scope.registeredGames.has(game) &&
    actor.role === "delivery-kit" &&
    payload.type === "scheduled-status" &&
    payload.kind === "runner" &&
    payload.status === null &&
    payload.sha === null &&
    payload.work === null
    ? `runner:${game}`
    : null;
}

interface DeliveryAttempt {
  readonly event: StoredEvent;
  outcome?: Json;
  consumed?: boolean;
}

/** Map each message in an unresolved delivery attempt to that attempt's latest sequence. */
function unresolvedDelivery(events: readonly StoredEvent[]): ReadonlyMap<string, number> {
  const wakes = new Map<string, DeliveryAttempt>();
  const reminders = new Map<string, DeliveryAttempt>();
  const coalesced: StoredEvent[] = [];
  for (const event of events) {
    const { kind, payload } = event;
    const wake = text(payload.wake);
    if (wake !== null) {
      if (kind === "wake.claimed") {
        wakes.set(wake, { event });
      } else if (kind === "wake.coalesced") {
        coalesced.push(event);
      } else if (kind === "wake.completed") {
        const claim = wakes.get(wake);
        if (claim && claim.event.payload.role === payload.role && payload.outcome !== undefined) {
          claim.outcome = payload.outcome;
        }
      }
    }
    const id = text(payload.id);
    if (id !== null) {
      if (kind === "reminder.claimed") {
        reminders.set(id, { event });
      } else if (kind === "reminder.settled") {
        const claim = reminders.get(id);
        if (claim && payload.outcome !== undefined) {
          claim.outcome = payload.outcome;
        }
      } else if (kind === "notice.consumed" || kind === "notice.released") {
        const claim = wakes.get(id) ?? reminders.get(id);
        if (
          claim !== undefined &&
          typeof payload.conversation === "string" &&
          claim.event.payload.role === payload.role &&
          (claim.event.payload.conversation ?? claim.event.payload.nativeId) ===
            payload.conversation &&
          (kind === "notice.consumed" ||
            (claim.event.kind === "wake.claimed" &&
              claim.outcome === "accepted" &&
              payload.claimSeq === claim.event.seq &&
              payload.reason === "accepted-queue-absent-originals-collected"))
        ) {
          claim.consumed = true;
        }
      }
    }
  }
  const referenced = new Map<string, number>();
  const addIds = (seq: number, values: Json | undefined, idsOfRecords = false) => {
    if (Array.isArray(values)) {
      for (const value of values) {
        const id: unknown = idsOfRecords && isRecord(value) ? value.id : value;
        if (typeof id === "string") {
          referenced.set(id, Math.max(seq, referenced.get(id) ?? 0));
        }
      }
    }
  };
  const wakeUnresolved = (claim: DeliveryAttempt | undefined) =>
    claim === undefined ||
    (!claim.consumed &&
      claim.outcome !== "guarded" &&
      claim.outcome !== "failed" &&
      !(claim.outcome === "accepted" && claim.event.payload.harness === "claude"));
  for (const claim of wakes.values()) {
    if (wakeUnresolved(claim)) {
      addIds(claim.event.seq, claim.event.payload.messages);
    }
  }
  for (const { payload, seq } of coalesced) {
    const claim = wakes.get(text(payload.wake)!);
    if (wakeUnresolved(claim)) {
      addIds(Math.max(seq, claim?.event.seq ?? 0), payload.messages);
    }
  }
  for (const { consumed, event, outcome } of reminders.values()) {
    if (!consumed && outcome !== "refused") {
      addIds(event.seq, event.payload.originals, true);
    }
  }
  return referenced;
}

/**
 * An unconfirmed import and each unresolved wake or reminder are delivery attempts. The
 * recipient's valid close after the latest attempt resolves them.
 */
function deliveryUnresolved(
  unresolved: ReadonlyMap<string, number>,
  id: string,
  { close, invalidClose, original }: Message,
): boolean {
  const attempt = Math.max(
    unresolved.get(id) ?? 0,
    original.payload.unconfirmed === true ? original.seq : 0,
  );
  return attempt > 0 && (close === undefined || invalidClose || close.seq <= attempt);
}

function openReferences(
  messages: ReadonlyMap<string, Message>,
  unresolved: ReadonlyMap<string, number>,
  archival: boolean,
): ReadonlySet<string> {
  const pending = [...messages]
    .filter(
      ([id, message]) =>
        message.close === undefined ||
        message.invalidClose ||
        deliveryUnresolved(unresolved, id, message),
    )
    .map(([id]) => id);
  const referenced = new Set<string>();
  while (pending.length > 0) {
    const links = messages.get(pending.pop()!)?.original.payload.links;
    if (!Array.isArray(links)) {
      continue;
    }
    for (const link of links) {
      if (
        isRecord(link) &&
        historyMessageLink(link.kind, link.ref, archival) &&
        typeof link.ref === "string" &&
        !referenced.has(link.ref)
      ) {
        referenced.add(link.ref);
        pending.push(link.ref);
      }
    }
  }
  return referenced;
}

type MutableStream = Omit<Stream, "protected"> & { readonly reasons: Map<Reason, Tally> };

/** Plan against one verified filesystem replay in commit order, with no writes or lookups. */
export function planFileCompaction(
  events: readonly StoredEvent[],
  scope: CompactionScope,
  alreadyReduced: ReadonlySet<number> = new Set(),
  observeMessage?: MessageCompactionObserver,
): CompactionPlan {
  let head: JournalHead = { hash: GENESIS, seq: 0 };
  const zeroWindow = scope.messageWindow === 0;
  const messages = new Map<string, Message>();
  const reviewOriginals = new Map<string, StoredEvent | null>();
  for (const event of events) {
    if (event.seq !== head.seq + 1 || event.prevHash !== head.hash) {
      throw new StoreError("compaction-snapshot-order");
    }
    head = { hash: event.hash, seq: event.seq };
    const { actor, kind, payload } = event;
    const id = text(payload.id);
    const reviewOriginal = kind === "review.brief" ? text(payload.messageId) : null;
    if (reviewOriginal !== null) {
      reviewOriginals.set(reviewOriginal, reviewOriginals.has(reviewOriginal) ? null : event);
    }
    if ((kind === "msg.sent" || kind === "msg.imported") && id !== null) {
      if (messages.has(id)) {
        throw new StoreError("compaction-duplicate-original");
      }
      // A terminal import closes at its own sequence until a historical retention reopens it.
      messages.set(id, {
        close: kind === "msg.imported" && terminal(payload.state) ? event : undefined,
        collected: false,
        invalidClose: false,
        original: event,
      });
      continue;
    }
    if (
      zeroWindow &&
      kind === "inbox.read" &&
      boundRole(event, payload.role) &&
      event.key === `inbox.read:${String(payload.role)}:${event.seq - 1}` &&
      Array.isArray(payload.delivered)
    ) {
      for (const received of payload.delivered) {
        const message = typeof received === "string" ? messages.get(received) : undefined;
        if (
          message !== undefined &&
          message.close === undefined &&
          message.original.payload.to === payload.role
        ) {
          message.collected = true;
        }
      }
    }
    const found = id === null ? undefined : messages.get(id);
    if (found === undefined) {
      continue;
    }
    if (
      zeroWindow &&
      kind === "msg.collected" &&
      id !== null &&
      event.key === `msg.collected:${id}` &&
      boundRole(event, payload.role) &&
      found.close === undefined &&
      found.original.payload.to === payload.role
    ) {
      found.collected = true;
    }
    const importedClose = found.close === found.original;
    if (kind === "msg.retained") {
      if (importedClose) {
        found.close = undefined;
      } else if (found.close !== undefined) {
        found.invalidClose = true;
      }
    } else if (kind === "msg.closed") {
      if (
        actor.role !== found.original.payload.to ||
        !terminal(payload.state) ||
        (found.close !== undefined && !importedClose)
      ) {
        found.invalidClose = true;
      } else {
        found.close = event;
      }
    }
  }

  const proof = scope.verifiedEvidence;
  const verification =
    proof?.head.seq === head.seq &&
    proof.head.hash === head.hash &&
    proof.registryRevision === scope.registryRevision
      ? proof
      : undefined;
  const unresolved = unresolvedDelivery(events);
  const referenced = openReferences(
    messages,
    unresolved,
    scope.legacyArchiveMessageIds !== undefined,
  );
  const runnerNotice = runnerNoticeVerifier(events, scope.registeredGames);
  const generated = new Set<string>();
  const authenticated = new Set<string>();
  if (zeroWindow) {
    for (const [id, { original }] of messages) {
      const sender = text(original.payload.from);
      const recipient = text(original.payload.to);
      if (
        sender === null ||
        recipient === null ||
        !scope.registeredRoles.has(sender) ||
        !scope.registeredRoles.has(recipient) ||
        original.key !== `msg.sent:${id}` ||
        !verifiedSenderEvent(original, sender)
      ) {
        continue;
      }
      const hasReview = reviewOriginals.has(id);
      const runnerProof = runnerNotice(original);
      const generatedProof = hasReview
        ? generatedReview(original, reviewOriginals.get(id), scope.registeredGames)
        : runnerProof === "verified";
      if (generatedProof) {
        generated.add(id);
      }
      // A malformed claimed operational notice cannot prove that it supersedes another message.
      if (runnerProof !== "unverified" && (!hasReview || generatedProof)) {
        authenticated.add(id);
      }
    }
  }
  const supersessions = zeroWindow ? verifiedSupersessions(messages, authenticated) : new Map();
  const streams = new Map<string, MutableStream>();
  const ranks = new Map<string, number>();
  const messageWindow = zeroWindow
    ? 0
    : Math.max(HISTORY_WINDOW, scope.messageWindow ?? HISTORY_WINDOW);

  function outside(kind: StreamKind, source: string): boolean {
    const key = `${kind}/${source}`;
    const rank = (ranks.get(key) ?? 0) + 1;
    ranks.set(key, rank);
    return rank > (kind === "messages" ? messageWindow : HISTORY_WINDOW);
  }

  function report(
    kind: StreamKind,
    source: string,
    event: StoredEvent,
    aged: boolean,
    reason: Reason | null,
  ): void {
    const key = `${kind}/${source}`;
    const stream = streams.get(key) ?? {
      eligible: zero(),
      kind,
      outsideWindow: zero(),
      reasons: new Map<Reason, Tally>(),
      source,
      total: zero(),
    };
    streams.set(key, stream);
    const journalBytes = Buffer.byteLength(canonicalJson(event));
    const payloadBytes = Buffer.byteLength(canonicalJson(event.payload));
    const bytes = {
      bodyBytes:
        kind === "messages" && typeof event.payload.body === "string"
          ? Buffer.byteLength(event.payload.body)
          : 0,
      count: 1,
      journalBytes,
      metadataBytes: journalBytes - payloadBytes,
      payloadBytes,
    };
    add(stream.total, bytes);
    if (aged) {
      add(stream.outsideWindow, bytes);
    }
    if (reason === null) {
      add(stream.eligible, bytes);
    } else {
      const tally = stream.reasons.get(reason) ?? zero();
      add(tally, bytes);
      stream.reasons.set(reason, tally);
    }
  }

  for (const [id, message] of [...messages].sort(
    ([, a], [, b]) => (b.close?.seq ?? 0) - (a.close?.seq ?? 0),
  )) {
    const { close, invalidClose, original } = message;
    const verifyLifecycle = zeroWindow && !alreadyReduced.has(original.seq);
    const sender = text(original.payload.from);
    const recipient = text(original.payload.to);
    const source =
      recipient !== null && scope.registeredRoles.has(recipient) ? recipient : "unknown";
    const ownershipKnown =
      recipient !== null &&
      scope.registeredRoles.has(recipient) &&
      sender !== null &&
      ((scope.registeredRoles.has(sender) &&
        (original.kind === "msg.imported" || sender === original.actor.role)) ||
        (sender === COORDINATION_STORE_ROLE &&
          original.kind === "msg.sent" &&
          systemSender(original.actor, sender)));
    const archival = scope.legacyArchiveMessageIds?.has(id) === true;
    const outsideWindow =
      close !== undefined && !invalidClose && ownershipKnown && outside("messages", source);
    const aged =
      outsideWindow || (archival && close !== undefined && !invalidClose && ownershipKnown);
    const duplicate = scope.legacyHandledDuplicates?.get(id);
    let reason: Reason | null = null;
    if (!ownershipKnown) {
      reason = "ownership-unverified";
    } else if (invalidClose) {
      reason = "close-sequence-unavailable";
    } else if (deliveryUnresolved(unresolved, id, message)) {
      reason = "delivery-unresolved";
    } else if (close === undefined) {
      // Historical retained originals replay as open.
      reason = "open-message";
    } else if (referenced.has(id)) {
      reason = "open-message-reference";
    } else if (
      (reviewOriginals.has(id) && !generated.has(id)) ||
      runnerNotice(original) === "unverified" ||
      (hasLegacyCompleteToken(original) &&
        !archival &&
        !(
          close === original &&
          ((original.payload.state === "superseded" &&
            scope.legacyCompleteTokenMessageIds?.has(id) === true) ||
            (duplicate !== undefined &&
              verifiedLegacyHandledDuplicate(events, original, duplicate)))
        ))
    ) {
      reason = "operational-body-reference";
    } else if (verifyLifecycle && (!ownerClosed(id, message) || !authenticated.has(id))) {
      reason = "message-lifecycle-unverified";
    } else if (
      verifyLifecycle &&
      close.payload.state === "superseded" &&
      supersessions.get(id) !== true
    ) {
      reason = "supersession-unverified";
    } else if (
      verifyLifecycle &&
      close.payload.state === "handled" &&
      !message.collected &&
      !generated.has(id)
    ) {
      reason = "collection-unverified";
    } else if (!aged) {
      reason = "within-window";
    } else if (verification?.messageIds.has(id) !== true) {
      reason = "replacement-unverified";
    }
    const displayed = alreadyReduced.has(original.seq) ? "already-compacted" : reason;
    report("messages", source, original, aged, displayed);
    observeMessage?.(original, displayed, close, reason, generated.has(id));
  }

  for (const event of [...events].reverse()) {
    const id = text(event.payload.id);
    if (event.kind === "msg.sent" || event.kind === "msg.imported") {
      if (id === null) {
        report("messages", "unknown", event, false, "ownership-unverified");
        observeMessage?.(event, "ownership-unverified", undefined, "ownership-unverified", false);
      }
      continue;
    }
    const source = routineSource(scope, event);
    if (source === null) {
      const knownStream =
        event.kind === "session.started" ||
        (event.kind === "bus.event" && event.payload.type === "scheduled-status");
      report(
        "other",
        event.kind,
        event,
        false,
        alreadyReduced.has(event.seq)
          ? "already-compacted"
          : knownStream
            ? "routine-source-unverified"
            : "protected-event-kind",
      );
      continue;
    }
    const aged = outside("routine", source);
    const reason = alreadyReduced.has(event.seq)
      ? "already-compacted"
      : !aged
        ? "within-window"
        : event.kind === "session.started" && !Object.hasOwn(event.payload, "cwd")
          ? "session-cwd-absent"
          : verification?.routineEventSequences.has(event.seq) === true
            ? null
            : "checkpoint-unverified";
    report("routine", source, event, aged, reason);
  }

  return {
    diskSavingsBytes: null,
    head,
    kind: "file-compaction-plan",
    registryRevision: scope.registryRevision,
    schema: 1,
    streams: [...streams.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, stream]) => {
        const { reasons, ...rest } = stream;
        return {
          ...rest,
          protected: [...reasons]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([reason, tally]) => ({ reason, ...tally })),
        };
      }),
    window: zeroWindow ? 0 : HISTORY_WINDOW,
  };
}
