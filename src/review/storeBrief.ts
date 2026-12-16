// Store one canonical review record per (game, slot), with scoped notices for actionable exceptions.
// `review show` prints the full record and renders its bounded summary (60 lines, 4096 bytes).
// The stable brief ID derives from (game, slot). Retries may continue unattempted wakes.
import { readRoleRoute, RouteError, routeRecipient } from "../adapters/shared/route.ts";
import type { ReviewResult } from "../core/cli/outcome.ts";
import type { GameLayout, Layout } from "../core/configuration/layout.ts";
import { resolveRole } from "../registry/resolve.ts";
import type { Store, StoreContext } from "../store/db.ts";
import {
  displayPolicyHold,
  policyHoldEntries,
  type PolicyHoldView,
} from "../store/decisions/policyHolds.ts";
import { holdGuard } from "../store/decisions/questions.ts";
import {
  checkDeliveryAccess,
  closeDeliveryStore,
  configuredDeliveryRole,
  type DeliveryAccess,
  deliveryRegistry,
  readDeliveryStore,
  writeDeliveryStore,
} from "../store/deliveryAuthority.ts";
import { canonicalJson, sha256 } from "../store/eventCodec.ts";
import { messageRow, messageRows } from "../store/messages/messages.ts";
import { clean, derivedId, storeNotice } from "../store/messages/notices.ts";
import { NEXT_REVIEW_BOUNDARY, retentionInstant } from "../store/messages/retention.ts";
import {
  pendingWakeRoles,
  rearmWake,
  type WakePorts,
  wakeRecipient,
  wakeState,
} from "../store/messages/wake.ts";
import { unreadMessages } from "../store/messages/wakeEvidence.ts";
import type { ProjectionRow } from "../store/projectionIndex.ts";
import { secretShape } from "../store/secrets.ts";
import { DELIVERY_KIT_ACTOR } from "../store/sessions/identity.ts";
import {
  type Json,
  type JsonObject,
  type MessageLink,
  type Retention,
  StoreError,
  type UnreadMessage,
} from "../store/types.ts";
import { readReadyHandoffs, type ReadyHandoff } from "./ready.ts";
import { type RecordedDecisions, recordedDecisions } from "./recordedDecisions.ts";
import { reviewBriefKey } from "./resultReceipt.ts";
import {
  type NativeCollect,
  type NativeSurvey,
  NO_CLAUDE_PROMPT_VISIBILITY,
  NO_PROMPT_VISIBILITY,
  surveyNative,
} from "./storeNative.ts";

export const BRIEF_MAX_LINES = 60;
export const BRIEF_MAX_BYTES = 4096;

interface StoreReviewContext extends StoreContext, DeliveryAccess {
  readonly layout: Layout;
  readonly ports?: WakePorts;
  /** Test hook: replaces the Codex control connection and the legacy collectors. */
  readonly collect?: NativeCollect;
}

interface RouteTarget {
  readonly recipient: string;
  readonly registeredRoles: ReadonlySet<string>;
}

/** The route recipient and members for this game's slot, or the typed result that ends it. */
function routeFor(context: StoreReviewContext, game: GameLayout): RouteTarget | ReviewResult {
  const { admission, layout } = context;
  const selected = admission === undefined ? undefined : deliveryRegistry(context, layout);
  const mapRole =
    selected === undefined || admission === undefined
      ? undefined
      : configuredDeliveryRole(admission, selected);
  let recipient: string;
  let targets: readonly string[];
  try {
    const route = readRoleRoute(layout, mapRole);
    if (route === null || route.host !== game.id) {
      return {
        detail: route === null ? "no review route" : "this game does not host the review route",
        reason: "nothing-due",
        status: "skipped",
      };
    }
    if (route.state === "held") {
      return { detail: "review route held", reason: "held", status: "skipped" };
    }
    recipient = routeRecipient(layout, route, mapRole);
    targets = route.targets;
  } catch (error) {
    if (error instanceof RouteError) {
      return {
        detail:
          "review route is unavailable or invalid; its owner must verify identities and ownership",
        reason: "route-unavailable",
        status: "deferred",
      };
    }
    throw error;
  }
  try {
    const registry = selected ?? deliveryRegistry(context, layout);
    for (const target of targets) {
      resolveRole(registry, target);
    }
    return {
      recipient: resolveRole(registry, recipient),
      registeredRoles: new Set(Object.keys(registry.roles)),
    };
  } catch {
    return {
      detail: "the review recipient is not a registered role",
      reason: "recipient-unavailable",
      status: "deferred",
    };
  }
}

export interface BriefException {
  readonly kind:
    | "store-question-pending"
    | "question-pending"
    | "question-unknown"
    | "worker-failed"
    | "worker-unknown"
    | "channel-unresolved"
    | "channel-unknown"
    | "work-ready"
    | "delivery-failed"
    | "stalled"
    | "retention-overdue"
    | "unconfirmed"
    | "wake-failed"
    | "wake-ambiguous"
    | "wake-guarded"
    | "wake-question-guarded";
  readonly role: string;
  readonly id?: string;
  readonly state?: string;
  readonly detail?: string;
  readonly retention?: Retention;
  readonly newlyStalled?: true;
  /** Automatic review messages remain visible and are excluded from new episode counts. */
  readonly reviewGenerated?: true;
  /** Copied prompt title in older briefs. */
  readonly title?: string;
  /** When a stalled, overdue or oldest question-guarded original was sent; older briefs omit it. */
  readonly sentAt?: string;
  /** The pending store question that withheld a `wake-question-guarded` role's wakes. */
  readonly question?: string;
}

export interface BriefRecord {
  readonly appId: string;
  readonly appName?: string;
  readonly slot: number;
  readonly recipient: string;
  readonly messageId: string;
  /** New reviews store the snapshot only. The message ID is used for an actionable notice, if any. */
  readonly eventDriven?: true;
  readonly newlyOverdue?: number;
  readonly counts: JsonObject;
  readonly exceptions: readonly BriefException[];
  /** Open (sent, delivered or retained) message IDs at this slot, for the next slot's ages. */
  readonly open: readonly string[];
  /** The unread snapshot at this slot, before any wake attempt. Older briefs omit it. */
  readonly unread?: readonly UnreadMessage[];
  /** The recipients with actionable unread originals at commit. */
  readonly wakePlan?: readonly {
    readonly role: string;
    readonly outstanding: string | null;
    readonly respectQuestions?: true;
  }[];
  readonly result: ReviewResult;
  readonly retentionRoutes?: readonly RetentionRoute[];
  /** Store-recorded questions and decisions, with no claim about native visibility. */
  readonly decisions: RecordedDecisions;
  /** The native question and child health checks as this slot read them. */
  readonly native: NativeSurvey;
  /** Active coordinator-issued policy holds recorded at this slot. */
  readonly policyHolds?: readonly PolicyHoldView[];
  /** Store work handoffs, absent from briefs recorded before work coverage. */
  readonly readyHandoffs?: readonly ReadyHandoff[];
  /** Worker failures any brief of this game has reported, so each is reminded once. */
  readonly reportedWorkerFailures: readonly string[];
}

/** Pick by newest slot, breaking cross-game ties by the original journal order. */
function matchingBrief(
  store: Store,
  matches: (row: ProjectionRow) => boolean,
): ProjectionRow | undefined {
  let found: ProjectionRow | undefined;
  for (const row of store.index.rows("review_briefs")) {
    if (
      matches(row) &&
      (found === undefined ||
        Number(row.slot) > Number(found.slot) ||
        (row.slot === found.slot && Number(row.seq) > Number(found.seq)))
    ) {
      found = row;
    }
  }
  return found;
}

function previousBrief(
  store: Store,
  game: string,
  slot: number,
  beforeSeq = Infinity,
): BriefRecord | undefined {
  const row = matchingBrief(
    store,
    (row) => row.game === game && Number(row.slot) < slot && Number(row.seq) < beforeSeq,
  );
  return row === undefined
    ? undefined
    : (store.eventAt(Number(row.seq))?.payload as unknown as BriefRecord | undefined);
}

function recordedBrief(store: Store, game: string, slot: number): BriefRecord | undefined {
  const row = store.index.get("review_briefs", [game, slot]);
  return row === undefined
    ? undefined
    : (store.eventAt(Number(row.seq))?.payload as unknown as BriefRecord | undefined);
}

/** Roles the native collector never read: their prompt visibility has no supported survey. */
const UNSURVEYED: ReadonlySet<string> = new Set([
  NO_CLAUDE_PROMPT_VISIBILITY,
  "native_harness_unsupported",
  "recipient_binding_ambiguous",
  "recipient_binding_invalid",
  "recipient_held",
  "recipient_unbound",
]);

/**
 * Collect each owner-attested pending Codex
 * question, each Codex role whose question state is unreadable, each worker failure no earlier
 * brief reported, each worker parent whose child health is unreadable, and each active Claude
 * role whose channel status is missing, names another conversation or is unreadable.
 */
function nativeExceptions(
  native: NativeSurvey,
  previous: BriefRecord | undefined,
): { exceptions: BriefException[]; reported: string[]; counts: JsonObject } {
  const exceptions: BriefException[] = [];
  const reported = new Set(previous?.reportedWorkerFailures ?? []);
  const questions = {
    clear: 0,
    historyComplete: 0,
    pending: 0,
    surveyed: 0,
    unavailableCapability: 0,
    unknown: 0,
    visibilityUnknown: 0,
  };
  const decisionMarkers = { clear: 0, pending: 0, unknown: 0 };
  const workers = {
    failed: 0,
    newlyReportedFailures: 0,
    ok: 0,
    partial: 0,
    previouslyVerified: 0,
    unknown: 0,
  };
  const nonActionable = new Set(["recipient_held", "native_harness_unsupported"]);
  for (const question of native.questions) {
    decisionMarkers[question.decisionRecord] += 1;
    questions[question.status] += 1;
    questions.surveyed += Number(!UNSURVEYED.has(question.visibilityReason));
    questions.visibilityUnknown += Number(question.visibility === "unknown");
    questions.unavailableCapability += Number(question.visibilityReason === NO_PROMPT_VISIBILITY);
    questions.historyComplete += Number(question.history.status === "complete");
    for (const pending of question.pending) {
      exceptions.push({
        detail:
          `owner-attested turn ${pending.turn} item ${pending.item}, question ${pending.index}; ` +
          "confirm in its conversation",
        kind: "question-pending",
        role: question.role,
      });
    }
    if (
      question.status === "unknown" &&
      question.reason !== NO_PROMPT_VISIBILITY &&
      !nonActionable.has(question.reason ?? "")
    ) {
      exceptions.push({
        detail: question.reason ?? "unavailable",
        kind: "question-unknown",
        role: question.role,
      });
    }
  }
  for (const worker of native.workers) {
    workers[worker.status] += 1;
    workers.partial += Number(worker.coverage === "partial");
    workers.failed += worker.failures.length;
    workers.previouslyVerified += worker.previouslyVerified?.length ?? 0;
    for (const [child, turn, code] of worker.failures) {
      const key = [worker.role, child, turn, code].join(" ");
      if (!reported.has(key)) {
        reported.add(key);
        workers.newlyReportedFailures += 1;
        exceptions.push({
          detail: `child ${child} turn ${turn} failed (${code}); the parent decides reassignment`,
          kind: "worker-failed",
          role: worker.role,
        });
      }
    }
    if (worker.status === "unknown" && !nonActionable.has(worker.reason ?? "")) {
      const reason = worker.reason ?? "unavailable";
      exceptions.push({
        detail: worker.coverage === "partial" ? `verified partial coverage (${reason})` : reason,
        kind: "worker-unknown",
        role: worker.role,
      });
    }
  }
  const channels = { current: 0, missing: 0, stale: 0, unreadable: 0 };
  for (const channel of native.channels ?? []) {
    channels[channel.status] += 1;
    if (channel.status === "current") {
      continue;
    }
    exceptions.push({
      detail:
        channel.status === "missing"
          ? "no channel status"
          : channel.status === "stale"
            ? `channel on ${channel.conversation!.slice(0, 8)}`
            : "channel status unreadable",
      kind: channel.status === "unreadable" ? "channel-unknown" : "channel-unresolved",
      role: channel.role,
    });
  }
  return {
    counts: {
      channels,
      claudeRoles: native.claudeRoles.length,
      decisionMarkers,
      questions,
      workers,
    },
    exceptions,
    reported: [...reported].sort(),
  };
}

/** Queue records are native observations. They do not count as unread durable originals. */
function nativeQueueCounts(queues: NativeSurvey["queues"]) {
  if (queues === undefined) {
    return undefined;
  }
  const counts = { complete: 0, partial: 0, queued: 0, unavailable: 0 };
  for (const { parent, workers } of queues) {
    for (const item of [parent, ...Object.values(workers)]) {
      counts[item.status] += 1;
      counts.queued += item.count ?? 0;
    }
  }
  return counts;
}

function retentionDeadline(retention: Retention): number | null {
  return retentionInstant(retention.nextBoundary.trim().replace(/^next scheduled review,\s*/i, ""));
}

/** Unqualified text describes an owner action or dependency, so only a declared time can expire. */
function retentionDue(slot: number, retention: Retention): boolean {
  const slotMs = slot * 1000;
  if (!(Date.parse(retention.at) < slotMs)) {
    return false;
  }
  const deadline = retentionDeadline(retention);
  return deadline === null
    ? retention.nextBoundary.trim().toLowerCase() === NEXT_REVIEW_BOUNDARY.toLowerCase()
    : deadline <= slotMs;
}

function retentionEpisode(exception: BriefException): string {
  const retention = exception.retention!;
  return sha256(
    canonicalJson([exception.id!, retention.owner, retention.reason.trim().replace(/\s+/g, " ")]),
  );
}

const RETENTION_NOTICE = "review-retention-overdue";

interface RetentionRoute {
  readonly episode: string;
  readonly id: string;
  readonly owner: string;
}

function noticeLinks(row: ProjectionRow): readonly MessageLink[] {
  return row.from_role === "delivery-kit"
    ? ((JSON.parse(row.links as string) as MessageLink[] | null) ?? [])
    : [];
}

function retentionNotice(links: readonly MessageLink[]): boolean {
  return links.some(({ kind, ref }) => kind === "event-kind" && ref === RETENTION_NOTICE);
}

/** Queue one packet per owner and record its keys independently of the packet. */
function routeOverdue(
  store: Store,
  registeredRoles: ReadonlySet<string>,
  slot: number,
  exceptions: readonly BriefException[],
): readonly RetentionRoute[] {
  const already = new Set<string>();
  for (const row of messageRows(store, null)) {
    const links = noticeLinks(row);
    if (retentionNotice(links)) {
      for (const { kind, ref } of links) {
        if (kind === "event") {
          already.add(ref);
        }
      }
    }
  }
  const due = exceptions
    .filter(({ kind, reviewGenerated }) => kind === "retention-overdue" && reviewGenerated !== true)
    .map((item) => ({
      episode: retentionEpisode(item),
      id: item.id!,
      item,
      owner: item.retention!.owner,
      prior: store.index.get("review_retention_routes", [item.id!]),
    }))
    .filter(
      ({ episode, owner, prior }) => prior?.episode !== episode && registeredRoles.has(owner),
    );
  const unrouted = due.filter(({ episode, prior }) => prior !== undefined || !already.has(episode));
  for (const [owner, entries] of Map.groupBy(unrouted, ({ owner }) => owner)) {
    const episodes = entries.map(({ episode }) => episode).sort();
    const count = `${entries.length} overdue coordination dependencies need your action.`;
    const header = `${count} Use the exact originals and the scheduled review record.`;
    const body = entries
      .slice(0, 20)
      .map(
        ({ item }) =>
          `- ${item.id!} via ${item.role}. ${clean(item.retention!.reason).slice(0, 180)}`,
      );
    storeNotice(store, {
      body: [header, ...body].join("\n"),
      fallback: header,
      id: derivedId(RETENTION_NOTICE, owner, slot, sha256(canonicalJson(episodes))),
      links: [
        { kind: "event-kind", ref: RETENTION_NOTICE },
        ...entries.flatMap(({ episode, item }) => [
          { kind: "event", ref: episode },
          { kind: "message", ref: item.id! },
        ]),
      ],
      to: owner,
    });
  }
  return due.map(({ episode, id, owner }) => ({ episode, id, owner }));
}

/** Keep the coordinator backstop for a new action without a registered direct owner. */
function unassignedReviewActions(
  current: Pick<BriefRecord, "exceptions" | "readyHandoffs">,
  previous: BriefRecord | undefined,
  registeredRoles: ReadonlySet<string>,
): MessageLink[] {
  const priorRetentions = new Set(
    previous?.exceptions.filter(({ kind }) => kind === "retention-overdue").map(retentionEpisode),
  );
  const messages = current.exceptions
    .filter(
      (item) =>
        item.reviewGenerated !== true &&
        ((item.kind === "stalled" &&
          item.newlyStalled === true &&
          !registeredRoles.has(item.role)) ||
          (item.kind === "retention-overdue" &&
            !registeredRoles.has(item.retention!.owner) &&
            !priorRetentions.has(retentionEpisode(item)))),
    )
    .map(({ id }) => ({ kind: "message", ref: id! }));
  const workKey = (item: ReadyHandoff) =>
    canonicalJson([item.repository, item.id, item.readyAt, item.parent?.owner ?? null]);
  const priorReady = new Set(previous?.readyHandoffs?.map(workKey));
  const work = (current.readyHandoffs ?? [])
    .filter(
      (item) =>
        item.parent !== null &&
        (item.parent.owner === null || !registeredRoles.has(item.parent.owner)) &&
        !priorReady.has(workKey(item)),
    )
    .map(({ id, repository }) => ({ kind: "work", ref: `${repository}:${id}` }));
  return [...messages, ...work];
}

/**
 * Starvation: each role whose own pending store question withheld a send-time wake for an
 * original that is still unread, with that question and the oldest such original. Every
 * recorded attempt counts, because a later review wake or a coalesced send replaces the latest
 * attempt without answering the question.
 */
function questionGuarded(store: Store, slot: number): BriefException[] {
  const unread = new Map(
    messageRows(store, null, ["sent"]).map((row) => [row.id as string, row] as const),
  );
  const found = new Map<
    string,
    { question: string; questionSeq: number; oldest: ProjectionRow; count: number }
  >();
  for (const link of store.index.rows("message_wakes")) {
    const message = unread.get(link.message_id as string);
    const attempt = store.index.get("wakes", [link.wake_id!]);
    if (
      message === undefined ||
      Number(link.coalesced) === 1 ||
      attempt?.outcome !== "guarded" ||
      attempt.detail !== "recipient-question-pending"
    ) {
      continue;
    }
    const role = message.to_role as string;
    const blocker =
      typeof link.blocker === "string"
        ? (JSON.parse(link.blocker) as { kind?: string; id?: string })
        : null;
    const question =
      blocker?.kind === "question" && typeof blocker.id === "string"
        ? store.index.get("questions", [blocker.id])
        : undefined;
    if (question?.state !== "pending" || question.role !== role) {
      continue;
    }
    const current = found.get(role);
    const seq = Number(link.seq);
    const older =
      current === undefined || Number(message.sent_seq) < Number(current.oldest.sent_seq);
    const newer = current === undefined || seq > current.questionSeq;
    found.set(role, {
      count: 0,
      oldest: older ? message : current.oldest,
      question: newer ? (question.id as string) : current.question,
      questionSeq: newer ? seq : current.questionSeq,
    });
  }
  for (const row of unread.values()) {
    const entry = found.get(row.to_role as string);
    if (entry !== undefined) {
      entry.count += 1;
    }
  }
  return [...found.keys()].sort().map((role): BriefException => {
    const { count, oldest, question } = found.get(role)!;
    const id = oldest.id as string;
    const sentAt = oldest.created_at as string;
    return {
      detail:
        `starvation, pending question ${question} withheld send-time wakes; ${count} unread, ` +
        `oldest guarded ${id}, age ${age(slot, sentAt)}; the owner answers or cancels it`,
      id,
      kind: "wake-question-guarded",
      question,
      role,
      sentAt,
    };
  });
}

function workReadyDetail(parent: ReadyHandoff["parent"]): string {
  return parent === null
    ? "no parent work linked"
    : `parent ${parent.repository}:${parent.id}, owner ${parent.owner ?? "unknown"}`;
}

/** Counts and exceptions from the store as it is now; the previous brief ages open messages. */
function survey(
  store: Store,
  previous: BriefRecord | undefined,
  native: NativeSurvey,
  slot: number,
): Omit<BriefRecord, "appId" | "slot" | "recipient" | "messageId" | "result"> {
  const rows = messageRows(store, null, ["sent", "delivered", "retained"]).sort((a, b) =>
    a.to_role === b.to_role ? 0 : (a.to_role as string) < (b.to_role as string) ? -1 : 1,
  );
  const reviewOriginals = new Set(
    store.index.rows("review_briefs").map(({ message_id }) => message_id),
  );
  function reviewGenerated(row: ProjectionRow): boolean {
    return (
      row.from_role === "delivery-kit" &&
      (reviewOriginals.has(row.id) ||
        noticeLinks(row).some(({ kind, ref }) => kind === "event-kind" && ref === "review-stuck") ||
        retentionNotice(noticeLinks(row)))
    );
  }
  const before = new Set(previous?.open ?? []);
  const stalledBefore = new Set(
    previous?.exceptions.filter((exception) => exception.kind === "stalled").map(({ id }) => id),
  );
  const byRole: Record<string, Record<string, number>> = {};
  const states: Record<string, number> = { delivered: 0, retained: 0, sent: 0 };
  const checked = nativeExceptions(native, previous);
  const decisions = recordedDecisions(store);
  const readyHandoffs = readReadyHandoffs(store);
  const policyHolds = policyHoldEntries(store, ["active"]).map(({ hold }) => hold);
  const starved = questionGuarded(store, slot);
  const nativeAndDecisionExceptions: BriefException[] = [
    ...decisions.pending.map(({ id, role }): BriefException => ({
      id,
      kind: "store-question-pending",
      role,
    })),
    ...starved,
    ...readyHandoffs.map(({ id, owner, parent, repository }): BriefException => ({
      detail: workReadyDetail(parent),
      id: `${repository}:${id}`,
      kind: "work-ready",
      role: owner ?? "unknown",
    })),
    ...checked.exceptions,
  ];
  const newStalls: BriefException[] = [];
  const exceptions: BriefException[] = [];
  let unconfirmed = 0;
  for (const row of rows) {
    const role = row.to_role as string;
    const state = row.state as string;
    const id = row.id as string;
    states[state] = (states[state] ?? 0) + 1;
    const counts = (byRole[role] ??= { delivered: 0, retained: 0, sent: 0 });
    counts[state] = (counts[state] ?? 0) + 1;
    if (Number(row.unconfirmed) === 1) {
      unconfirmed += 1;
      exceptions.push({ id, kind: "unconfirmed", role, state });
    } else if (before.has(id)) {
      const info = {
        id,
        role,
        sentAt: row.created_at as string,
        state,
        ...(reviewGenerated(row) ? { reviewGenerated: true as const } : {}),
      };
      if (state !== "retained") {
        if (stalledBefore.has(id)) {
          exceptions.push({ ...info, kind: "stalled" });
        } else {
          newStalls.push({ ...info, kind: "stalled", newlyStalled: true });
        }
      } else if (typeof row.retention === "string") {
        const retention = JSON.parse(row.retention) as Retention;
        if (retentionDue(slot, retention)) {
          exceptions.push({ ...info, kind: "retention-overdue", retention });
        }
      }
    }
  }
  const wakes = { ambiguous: 0, failed: 0, guarded: 0, outstanding: 0, questionGuarded: 0 };
  const starvedRoles = new Set(starved.map(({ role }) => role));
  wakes.questionGuarded = starvedRoles.size;
  for (const role of store.index
    .rows("wake_state")
    .map(({ role }) => role as string)
    .sort()) {
    const id = wakeState(store, role).outstanding;
    const row = id === null ? undefined : store.index.get("wakes", [id]);
    if (row === undefined) {
      continue;
    }
    wakes.outstanding += 1;
    const outcome = (row.outcome as string | null) ?? "ambiguous";
    if (outcome === "failed" || outcome === "ambiguous") {
      wakes[outcome] += 1;
      exceptions.push({
        detail: (row.detail as string | null) ?? "no outcome recorded",
        kind: outcome === "failed" ? "wake-failed" : "wake-ambiguous",
        role,
      });
    }
  }
  const latestWakes = new Map<string, ProjectionRow>();
  for (const row of store.index.rows("wakes")) {
    const role = row.role as string;
    if (Number(row.seq) > Number(latestWakes.get(role)?.seq ?? 0)) {
      latestWakes.set(role, row);
    }
  }
  // `guarded` counts each role a guard withholds: its latest attempt, or its own pending question.
  const guarded = new Set(starvedRoles);
  const pendingQuestionRoles = new Set(decisions.pending.map(({ role }) => role));
  for (const role of pendingWakeRoles(store)) {
    if (wakeState(store, role).outstanding !== null) {
      continue;
    }
    const last = latestWakes.get(role);
    if (
      last?.outcome === "guarded" &&
      (last.detail !== "recipient-question-pending" || pendingQuestionRoles.has(role))
    ) {
      guarded.add(role);
      const detail = (last.detail as string | null) ?? "guarded";
      if (!(starvedRoles.has(role) && detail === "recipient-question-pending")) {
        exceptions.push({ detail, kind: "wake-guarded", role });
      }
    }
  }
  wakes.guarded = guarded.size;
  const afterSeq =
    previous === undefined
      ? 0
      : Number(store.index.get("review_briefs", [previous.appId, previous.slot])?.seq ?? 0);
  const unread = unreadMessages(store, null);
  const queues = nativeQueueCounts(native.queues);
  const runnerEvents = store.events({ afterSeq, kinds: ["bus.event", "bus.complete"] });
  const completes = runnerEvents.filter(({ kind }) => kind === "bus.complete").length;
  return {
    counts: {
      byRole: byRole as unknown as Json,
      completes,
      decisions: {
        pending: decisions.pending.length,
        recorded: decisions.recorded.reduce((sum, decision) => sum + decision.count, 0),
        recordedAnswers: decisions.answers?.length ?? 0,
      },
      native: checked.counts,
      ...(queues === undefined ? {} : { nativeQueues: queues }),
      open: rows.length,
      policyHolds: policyHolds.length,
      readyHandoffs: readyHandoffs.length,
      runnerEvents: runnerEvents.length - completes,
      states,
      unconfirmed,
      unread: unread.length,
      wakes,
    },
    decisions,
    exceptions: [...nativeAndDecisionExceptions, ...newStalls, ...exceptions],
    native,
    open: rows.map((row) => row.id as string),
    policyHolds,
    readyHandoffs,
    reportedWorkerFailures: checked.reported,
    unread,
  };
}

function exceptionLine(exception: BriefException, titles: boolean): string {
  switch (exception.kind) {
    case "store-question-pending":
      return `- store-question-pending ${exception.role}: ${exception.id}; verify in its conversation`;
    case "question-pending":
      return (
        `- question-pending ${exception.role}: ` +
        `${titles && exception.title !== undefined ? `"${exception.title}", ` : ""}${exception.detail}`
      );
    case "delivery-failed":
      return `- delivery-failed ${exception.role}: ${exception.detail} (event ${exception.id})`;
    case "work-ready":
      return `- work-ready ${exception.id} from ${exception.role}: ${exception.detail}`;
    case "unconfirmed":
      return `- unconfirmed ${exception.id} to ${exception.role}: the recipient confirms or closes it`;
    default:
      return `- ${exception.kind} ${exception.role}: ${exception.detail}`;
  }
}

function age(slot: number, at: string | undefined): string {
  const minutes = Math.max(0, Math.floor((slot * 1000 - Date.parse(at ?? "")) / 60_000));
  if (!Number.isFinite(minutes)) {
    return "unknown";
  }
  return minutes < 120
    ? `${minutes}m`
    : minutes < 48 * 60
      ? `${Math.floor(minutes / 60)}h`
      : `${Math.floor(minutes / 1440)}d`;
}

const VISIBILITY = new Set<BriefException["kind"]>([
  "question-unknown",
  "worker-unknown",
  "channel-unknown",
  "channel-unresolved",
]);

function decisionKey(item: BriefException): string | undefined {
  if (item.kind === "store-question-pending" || item.kind === "question-pending") {
    return JSON.stringify([item.kind, item.role, item.id ?? item.detail]);
  }
  return undefined;
}

function groupKey(item: BriefException): string | undefined {
  if (VISIBILITY.has(item.kind)) {
    return JSON.stringify([item.kind, item.detail]);
  }
  if (item.kind === "stalled" || item.kind === "retention-overdue") {
    return JSON.stringify([item.kind, item.role]);
  }
  return undefined;
}

/** Order the operator view only. Keep each group at its first member's priority. */
function exceptionLines(
  exceptions: readonly BriefException[],
  slot: number,
  titles: boolean,
  previous: readonly BriefException[],
  stillReady: ReadonlySet<string>,
): { readonly line: string; readonly weight: number }[] {
  const prior = new Set(previous.map(decisionKey));
  const carried = (item: BriefException) =>
    item.kind === "work-ready" && item.id !== undefined && stillReady.has(item.id);
  function priority(item: BriefException): number {
    const decision = decisionKey(item);
    if (decision !== undefined) {
      return prior.has(decision) ? 3 : 0;
    }
    if (item.kind === "wake-failed" || item.kind === "delivery-failed") {
      return 1;
    }
    if (item.kind === "retention-overdue" || carried(item)) {
      return 2;
    }
    if (
      item.kind === "wake-ambiguous" ||
      item.kind === "worker-failed" ||
      item.kind === "wake-question-guarded" ||
      item.newlyStalled
    ) {
      return 3;
    }
    return VISIBILITY.has(item.kind) ? 5 : 4;
  }
  const sorted = exceptions.toSorted((a, b) => priority(a) - priority(b));
  const groups = Map.groupBy(sorted, (item, index) => groupKey(item) ?? index);
  const lines: { line: string; weight: number }[] = [];
  for (const group of groups.values()) {
    const exception = group[0]!;
    if (VISIBILITY.has(exception.kind) && group.length > 1) {
      lines.push({
        line: `- ${exception.kind} (${group.length} roles): ${exception.detail}`,
        weight: group.length,
      });
      continue;
    }
    if (exception.kind !== "stalled" && exception.kind !== "retention-overdue") {
      const suffix = carried(exception) ? ", still ready since previous review" : "";
      lines.push({ line: exceptionLine(exception, titles) + suffix, weight: 1 });
      continue;
    }
    const oldest = group.reduce((first, item) =>
      Date.parse(item.sentAt ?? "") < Date.parse(first.sentAt ?? "") ? item : first,
    );
    const summary = `oldest ${oldest.id}, age ${age(slot, oldest.sentAt)}`;
    const newly = group.filter((item) => item.newlyStalled === true).length;
    lines.push({
      line:
        exception.kind === "stalled"
          ? `- stalled ${exception.role}: ${group.length} open across two slots ` +
            `(${newly} newly stalled), ${summary}`
          : `- retention-overdue ${exception.role}: ${group.length} due, ${summary}; ` +
            "recipient reconciles each original with its owner",
      weight: group.length,
    });
  }
  return lines;
}

/** The one-page brief: counts, then exceptions while the page has room, then the detail command. */
export function composeBrief(
  game: Pick<GameLayout, "id" | "name">,
  slot: number,
  record: Pick<BriefRecord, "counts" | "exceptions" | "readyHandoffs">,
  options: {
    readonly newlyOverdue?: number;
    readonly titles?: boolean;
    readonly previous?: Pick<BriefRecord, "exceptions" | "readyHandoffs">;
  } = {},
): string {
  const titles = options.titles !== false;
  const counts = record.counts as Record<string, Json>;
  const native = counts.native as {
    claudeRoles: number;
    decisionMarkers?: { clear: number; pending: number; unknown: number };
    questions: Record<string, number>;
    workers: {
      failed: number;
      newlyReportedFailures?: number;
      ok: number;
      partial?: number;
      previouslyVerified?: number;
      unknown: number;
    };
  };
  const states = counts.states as Record<string, number>;
  const wakes = counts.wakes as Record<string, number>;
  const nativeQueues = counts.nativeQueues as
    { complete: number; partial: number; queued: number; unavailable: number } | undefined;
  const decisions = counts.decisions as Record<string, number>;
  const byRole = (counts.byRole ?? {}) as Record<string, Record<string, number>>;
  const partialWorkers = native.workers.partial ?? 0;
  const questionGuarded =
    Number(wakes.questionGuarded ?? 0) > 0
      ? ` (${wakes.questionGuarded} by the role's own pending question)`
      : "";
  const unavailableCapability = native.questions.unavailableCapability ?? 0;
  const visibilityRoles = unavailableCapability === 1 ? "role" : "roles";
  const newlyReportedFailures = native.workers.newlyReportedFailures;
  const failureSuffix =
    newlyReportedFailures === undefined ? "" : ` (${newlyReportedFailures} newly reported)`;
  const newlyStalled = record.exceptions.filter(
    (item) => item.newlyStalled === true && item.reviewGenerated !== true,
  ).length;
  const newlyOverdue = options.newlyOverdue ?? 0;
  const show = `coordination-kit review show --app ${game.id} --slot ${new Date(slot * 1000).toISOString()}`;
  const head = [
    `Scheduled review, ${game.name}, slot ${new Date(slot * 1000).toISOString()} (stored brief)`,
    `Open messages: ${String(counts.open)} (unread ${states.sent}, ` +
      `delivered awaiting disposition ${states.delivered}, ` +
      `retained ${states.retained}); unconfirmed ${String(counts.unconfirmed)}`,
    ...(Number(states.sent) > 0 ? ["Use msg inbox --peek for current recipient status."] : []),
    `Exceptions: ${record.exceptions.length}`,
  ];
  const coverage = [
    ...(nativeQueues === undefined
      ? []
      : [
          "Native queues: " +
            `${nativeQueues.complete} complete, ${nativeQueues.partial} partial, ` +
            `${nativeQueues.unavailable} unavailable; ${nativeQueues.queued} queued in complete reads.`,
        ]),
    `Wakes: ${wakes.outstanding} outstanding, ${wakes.failed} failed, ${wakes.ambiguous} ambiguous, ` +
      `${wakes.guarded} guarded${questionGuarded}`,
    `Runner since the previous brief: ${String(counts.runnerEvents)} events, ` +
      `${String(counts.completes)} COMPLETE`,
    `Store decisions: ${decisions.recorded} recorded, ${decisions.pending} pending questions`,
    ...(Number(decisions.recordedAnswers) > 0
      ? [
          `Durable answers: ${decisions.recordedAnswers} owners with a recorded answer; see review detail.`,
        ]
      : []),
    ...(Number(counts.policyHolds) > 0
      ? [`Active user policy holds: ${String(counts.policyHolds)}`]
      : []),
    ...(Number(native.questions.surveyed) > 0
      ? [
          `Native prompt visibility: ${native.questions.visibilityUnknown} unknown; history: ` +
            `${native.questions.historyComplete} complete, ${native.questions.pending} with pending attestations`,
          ...(unavailableCapability > 0
            ? [
                `Exact native prompt inspection unavailable for ${unavailableCapability} ${visibilityRoles}.`,
              ]
            : []),
          ...(native.decisionMarkers === undefined
            ? []
            : [
                `Local decision markers: ${native.decisionMarkers.clear} clear, ` +
                  `${native.decisionMarkers.pending} pending, ${native.decisionMarkers.unknown} unknown.`,
              ]),
        ]
      : []),
    ...(Number(counts.readyHandoffs) > 0
      ? [`Ready work handoffs: ${String(counts.readyHandoffs)}`]
      : []),
    `Worker parents: ${native.workers.ok} complete, ${partialWorkers} partial, ` +
      `${native.workers.unknown - partialWorkers} unknown, ` +
      `${native.workers.failed} failed children${failureSuffix}`,
    ...(Number(native.workers.previouslyVerified) > 0
      ? [
          `Earlier verified worker observations: ${native.workers.previouslyVerified}; see review detail.`,
        ]
      : []),
    ...(newlyStalled > 0 || newlyOverdue > 0
      ? [
          `New review exceptions: ${newlyStalled} newly stalled, ${newlyOverdue} newly overdue retained`,
        ]
      : []),
    ...Object.entries(byRole).map(
      ([role, c]) =>
        `  ${role}: unread ${c.sent}, delivered awaiting disposition ${c.delivered}, retained ${c.retained}`,
    ),
  ];
  const tail = [
    `Detail: ${show}`,
    "Record handling with msg done or keep an item open with msg retain. A wake or this brief is not handling.",
  ];
  const lines = [...head];
  const fits = (extra: readonly string[]) => {
    const all = [...lines, ...extra, ...tail].join("\n");
    return (
      all.split("\n").length <= BRIEF_MAX_LINES && Buffer.byteLength(all, "utf8") <= BRIEF_MAX_BYTES
    );
  };
  const readyKey = (item: ReadyHandoff) => JSON.stringify([item.repository, item.id, item.readyAt]);
  const priorReady = new Set(options.previous?.readyHandoffs?.map(readyKey));
  const stillReady = new Set(
    (record.readyHandoffs ?? [])
      .filter((item) => item.readyAt && priorReady.has(readyKey(item)))
      .map((item) => `${item.repository}:${item.id}`),
  );
  let remaining = record.exceptions.length;
  for (const { line, weight } of exceptionLines(
    record.exceptions,
    slot,
    titles,
    options.previous?.exceptions ?? [],
    stillReady,
  )) {
    const more = remaining > weight ? [`- ${remaining - weight} more: ${show}`] : [];
    if (!fits([line, ...more])) {
      continue;
    }
    lines.push(line);
    remaining -= weight;
  }
  if (remaining > 0) {
    lines.push(`- ${remaining} more: ${show}`);
  }
  for (const line of coverage) {
    if (!fits([line])) {
      break;
    }
    lines.push(line);
  }
  return [...lines, ...tail].join("\n");
}

/** Wake only the roles in this slot's plan which have no durable attempt yet. */
async function wakeBrief(
  context: StoreReviewContext,
  store: Store,
  record: BriefRecord,
  recipient: string,
): Promise<void> {
  const { appId: game, messageId, slot, wakePlan } = record;
  if (wakePlan === undefined || record.recipient !== recipient) {
    return;
  }
  if (matchingBrief(store, (row) => row.game === game && Number(row.slot) > slot) !== undefined) {
    return;
  }
  const boundary = store.generationResetHead();
  const recordedSeq = Number(store.index.get("review_briefs", [game, slot])?.seq);
  // A pre-reset brief may finish proven unattempted wakes for its own still-unread originals.
  // It cannot rearm recipients of messages that arrived after the brief was saved.
  const throughSeq =
    boundary !== undefined && recordedSeq <= boundary.seq ? recordedSeq : undefined;
  // The scheduled brief recipient keeps the review backstop. Peer wakes respect questions.
  const wake = {
    env: context.env,
    layout: context.layout,
    store,
  };
  for (const { outstanding, respectQuestions, role } of wakePlan) {
    if (context.admission !== undefined) {
      continue;
    }
    const attempt = {
      key: `wake.rearmed:review:${messageId}:${role}`,
      outstanding,
      ...(throughSeq === undefined ? {} : { throughSeq }),
    };
    checkDeliveryAccess(context, context.layout, true);
    if (rearmWake(store, DELIVERY_KIT_ACTOR, role, `review ${game} ${slot}`, attempt)) {
      // eslint-disable-next-line no-await-in-loop
      await wakeRecipient(
        {
          ...wake,
          ports:
            role !== recipient || respectQuestions === true
              ? { ...context.ports }
              : { ...context.ports, storeGuard: context.ports?.storeGuard ?? holdGuard },
        },
        role,
      );
    }
  }
}

/** Store this slot's brief once, then wake the recipients whose attempt has not begun. */
export async function storeReview(
  context: StoreReviewContext,
  game: GameLayout,
  slot: number,
): Promise<ReviewResult> {
  checkDeliveryAccess(context, context.layout, true);
  const route = routeFor(context, game);
  if (!("recipient" in route)) {
    return route;
  }
  const { recipient, registeredRoles } = route;
  const beforeSurvey = writeDeliveryStore(context, context.layout);
  let previousWorkers: NativeSurvey["workers"] | undefined;
  try {
    const earlier = recordedBrief(beforeSurvey, game.id, slot);
    if (earlier !== undefined) {
      await wakeBrief(context, beforeSurvey, earlier, recipient);
      return earlier.result;
    }
    previousWorkers = previousBrief(beforeSurvey, game.id, slot)?.native?.workers ?? undefined;
  } finally {
    closeDeliveryStore(context, beforeSurvey);
  }
  // Native checks run outside the transaction. Select the current store after they finish.
  const native = await surveyNative(
    {
      clock: context.clock,
      env: context.env,
      layout: context.layout,
      ...(context.admission === undefined ? {} : { admission: context.admission }),
      ...(context.collect === undefined ? {} : { collect: context.collect }),
      ...(context.ports?.connect === undefined ? {} : { connect: context.ports.connect }),
    },
    slot,
    previousWorkers,
  );
  const store = writeDeliveryStore(context, context.layout);
  try {
    const record = store.transaction((): BriefRecord => {
      const recorded = recordedBrief(store, game.id, slot);
      if (recorded !== undefined) {
        return recorded;
      }
      const previous = previousBrief(store, game.id, slot);
      const surveyed = survey(store, previous, native, slot);
      const messageId = derivedId("review-brief", game.id, slot);
      const priorRetentions = new Set(
        previous?.exceptions
          .filter((item) => item.kind === "retention-overdue")
          .map(retentionEpisode),
      );
      const newlyOverdue = surveyed.exceptions.filter(
        (item) =>
          item.kind === "retention-overdue" &&
          item.reviewGenerated !== true &&
          !priorRetentions.has(retentionEpisode(item)),
      ).length;
      const actions = unassignedReviewActions(surveyed, previous, registeredRoles);
      if (actions.length > 0) {
        const body =
          "These review references need a registered owner. " +
          `Run coordination-kit review show --app ${game.id} --slot ${new Date(slot * 1000).toISOString()}.`;
        storeNotice(store, { body, fallback: body, id: messageId, links: actions, to: recipient });
      }
      const retentionRoutes = routeOverdue(store, registeredRoles, slot, surveyed.exceptions);
      const result: ReviewResult = {
        detail:
          `brief ${messageId} stored for ${recipient}: ${String(surveyed.counts.open)} open, ` +
          `${surveyed.exceptions.length} exceptions`,
        reason: null,
        status: "delivered",
      };
      const record: BriefRecord = {
        ...surveyed,
        appId: game.id,
        appName: game.name,
        eventDriven: true,
        messageId,
        ...(newlyOverdue === 0 ? {} : { newlyOverdue }),
        recipient,
        ...(retentionRoutes.length === 0 ? {} : { retentionRoutes }),
        result,
        slot,
        wakePlan: pendingWakeRoles(store)
          .sort((a, b) => Number(b === recipient) - Number(a === recipient))
          .map((role) => ({
            outstanding: wakeState(store, role).outstanding,
            ...(role === recipient ? {} : { respectQuestions: true as const }),
            role,
          })),
      };
      store.append({
        actor: DELIVERY_KIT_ACTOR,
        key: reviewBriefKey(game.id, slot),
        kind: "review.brief",
        payload: record as unknown as JsonObject,
      });
      return record;
    });
    await wakeBrief(context, store, record, recipient);
    return record.result;
  } finally {
    closeDeliveryStore(context, store);
  }
}

function displayRoleCounts(counts: JsonObject, publicName: (role: string) => string): JsonObject {
  const byRole = counts?.byRole;
  if (byRole === null || typeof byRole !== "object" || Array.isArray(byRole)) {
    return counts;
  }
  const entries = Object.entries(byRole);
  const groups = Map.groupBy(entries, ([role]) => publicName(role));
  return {
    ...counts,
    byRole: Object.fromEntries(
      entries.map(([role, value]) => {
        const name = publicName(role);
        // A historic bucket may already have used this name. Keep both buckets distinct.
        return [groups.get(name)?.length === 1 ? name : role, value];
      }),
    ),
  };
}

function displayBrief(record: BriefRecord, publicName: (role: string) => string): BriefRecord {
  const optionalRole = (role: string | null) => (role === null ? null : publicName(role));
  const label = <T extends { readonly role: string }>(row: T): T => ({
    ...row,
    role: publicName(row.role),
  });
  const { decisions, native, policyHolds, readyHandoffs, unread } = record;
  const handoffs = readyHandoffs?.map((row) => ({
    ...row,
    owner: optionalRole(row.owner),
    parent: row.parent && { ...row.parent, owner: optionalRole(row.parent.owner) },
  }));
  const readyById = new Map(handoffs?.map((row) => [`${row.repository}:${row.id}`, row]));
  return {
    ...record,
    counts: displayRoleCounts(record.counts, publicName),
    ...(decisions && {
      decisions: {
        ...decisions,
        pending: decisions.pending.map(label),
        recorded: decisions.recorded.map(label),
        ...(decisions.answers && { answers: decisions.answers.map(label) }),
      },
    }),
    exceptions: record.exceptions.map((row) => {
      const handoff =
        record.eventDriven && row.kind === "work-ready" && row.id
          ? readyById.get(row.id)
          : undefined;
      return {
        ...label(row),
        ...(handoff && { detail: workReadyDetail(handoff.parent) }),
        ...(row.retention && {
          retention: { ...row.retention, owner: publicName(row.retention.owner) },
        }),
      };
    }),
    ...(native && {
      native: {
        ...native,
        claudeRoles: native.claudeRoles.map(publicName),
        questions: native.questions.map(label),
        workers: native.workers.map(label),
        ...(native.channels && { channels: native.channels.map(label) }),
        ...(native.queues && { queues: native.queues.map(label) }),
      },
    }),
    ...(policyHolds && {
      policyHolds: policyHolds.map((row) => ({
        ...row,
        policy: displayPolicyHold(row.policy, publicName),
        role: optionalRole(row.role),
      })),
    }),
    ...(handoffs && { readyHandoffs: handoffs }),
    ...(unread && {
      unread: unread.map((row) => ({
        ...row,
        from: publicName(row.from),
        to: publicName(row.to),
        wake: {
          ...row.wake,
          blocker: row.wake.blocker && {
            ...row.wake.blocker,
            id:
              row.wake.blocker.kind === "registry"
                ? publicName(row.wake.blocker.id)
                : row.wake.blocker.id,
            owner: optionalRole(row.wake.blocker.owner),
          },
        },
      })),
    }),
    recipient: publicName(record.recipient),
  };
}

/** Read a stored brief, optionally projecting role labels in its operator view. */
export function showBrief(
  context: DeliveryAccess,
  layout: Layout,
  selection: { readonly game?: string; readonly slot?: number },
  publicName?: (role: string) => string,
): BriefRecord & { readonly body: string; readonly at: string } {
  const store = readDeliveryStore(context, layout);
  if (store === null) {
    throw new StoreError("brief-missing");
  }
  try {
    const row = matchingBrief(
      store,
      (row) =>
        (selection.game === undefined || row.game === selection.game) &&
        (selection.slot === undefined || row.slot === selection.slot),
    );
    const event = row === undefined ? undefined : store.eventAt(Number(row.seq));
    if (event === undefined) {
      throw new StoreError("brief-missing");
    }
    const record = event.payload as unknown as BriefRecord;
    const display = publicName === undefined ? record : displayBrief(record, publicName);
    let body: string;
    if (record.eventDriven === true) {
      const game = { id: record.appId, name: record.appName ?? record.appId };
      const previous = previousBrief(store, record.appId, record.slot, event.seq);
      const afterSeq = previous
        ? Number(store.index.get("review_briefs", [previous.appId, previous.slot])?.seq ?? 0)
        : 0;
      const deliveryFailures = store
        .events({ afterSeq, kinds: ["bus.event"] })
        .flatMap(({ payload, seq }): BriefException[] => {
          const { appId: app, id, kind, status } = payload;
          if (
            seq >= event.seq ||
            typeof app !== "string" ||
            typeof id !== "string" ||
            typeof kind !== "string" ||
            !["gate", "push", "ci", "deploy"].includes(kind) ||
            (status !== "failed" && status !== "timeout")
          ) {
            return [];
          }
          return [{ detail: `${kind} ${status}`, id, kind: "delivery-failed", role: app }];
        });
      const rendered = { ...display, exceptions: [...display.exceptions, ...deliveryFailures] };
      const options = {
        newlyOverdue: record.newlyOverdue ?? 0,
        previous: {
          exceptions: (previous?.exceptions ?? []).map((item) =>
            publicName ? { ...item, role: publicName(item.role) } : item,
          ),
          readyHandoffs: previous?.readyHandoffs ?? [],
        },
      };
      body = composeBrief(game, record.slot, rendered, options);
      if (secretShape(body) !== null) {
        body = composeBrief(game, record.slot, rendered, { ...options, titles: false });
      }
    } else {
      body = (messageRow(store, record.messageId)?.body as string | null) ?? "";
    }
    return {
      ...display,
      at: event.at,
      body,
    };
  } finally {
    closeDeliveryStore(context, store);
  }
}
