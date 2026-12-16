import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { REF, sha256 } from "../../eventCodec.ts";
import { messageDecision } from "../../messages/decisions.ts";
import { ensure, GENESIS, ROLE, type StoredEvent, StoreError } from "../../types.ts";
import type { CheckpointHead } from "./checkpoint.ts";
import {
  authenticatedRequestClosures,
  type ClosedRequestReference,
  historicalRequestReference,
} from "./closedHistoryRequestReferences.ts";
import {
  handledNativeOriginal,
  readWorkCitation,
  verifiedWorkCitation,
  type WorkCitationProof,
} from "./closedHistoryWorkCitations.ts";
import {
  type LegacyHandledDuplicate,
  verifiedLegacyHandledDuplicate,
} from "./legacyHandledDuplicate.ts";
import { hasLegacyCompleteToken } from "./plan.ts";

const HEX = /^[a-f0-9]{64}$/;
const WINDOW = 100;
const STATE = "requested-cohort-not-activation-evidence";
const INVALID = "closed-history-cohort-invalid";
const PATH_INVALID = "closed-history-cohort-path-invalid";
const BASELINE_MISMATCH = "closed-history-cohort-baseline-mismatch";
const ENTRY_MISMATCH = "closed-history-cohort-entry-mismatch";
const COHORT_KEYS = ["count", "head", "originals", "registryRevision", "schema", "state", "window"];

export interface ClosedHistoryOriginalApproval {
  readonly legacyArchive?: true;
  readonly archiveDecline?: DeclineReference;
  readonly archiveReviewOpen?: readonly ReviewOpenReference[];
  readonly archiveWorkCitation?: WorkCitationProof;
  readonly archiveWorkChain?: true;
  readonly closedRequestReferences?: readonly ClosedRequestReference[];
  readonly legacyCompleteToken?: true;
  readonly legacyHandledDuplicate?: LegacyHandledDuplicate;
  readonly legacyWorkerTarget?: string;
}

interface CohortOriginal extends ClosedHistoryOriginalApproval {
  readonly id: string;
  readonly owner: string;
  readonly originalSeq: number;
  readonly closeSeq: number;
  readonly disposition: "handled" | "superseded";
  readonly bodySha256: string;
  readonly archiveWorkerRoute?: ArchiveWorkerRoute;
}

interface ArchiveWorkerRoute {
  readonly evidence: string;
  readonly evidenceSha256: string;
  readonly parentReceiptId: string;
  readonly parentReceiptSeq: number;
  readonly target: string;
}

interface ReviewOpenReference {
  readonly index: number;
  readonly seq: number;
}

interface DeclineReference {
  readonly promptSeq: number;
  readonly replySeq: number;
}

export interface ClosedHistoryCohort {
  readonly schema: 1;
  readonly state: typeof STATE;
  readonly head: CheckpointHead;
  readonly registryRevision: number;
  readonly window: 0 | typeof WINDOW;
  readonly count: number;
  readonly legacyArchive?: true;
  readonly archiveWorkChain?: true;
  readonly originals: readonly CohortOriginal[];
  readonly sha256: string;
}

function exactKeys(value: Record<string, unknown>, keys: string): boolean {
  return Object.keys(value).sort().join(",") === keys;
}

function integer(value: unknown, minimum = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function digest(value: unknown): value is string {
  return typeof value === "string" && HEX.test(value);
}

function readRequestReferences(
  value: unknown,
  originalSeq: number,
  headSeq: number,
): readonly ClosedRequestReference[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  ensure(Array.isArray(value) && value.length > 0, INVALID);
  let previous = originalSeq;
  return (value as unknown[]).map((entry) => {
    ensure(
      isRecord(entry) &&
        exactKeys(entry, "request,seq") &&
        typeof entry.request === "string" &&
        REF.test(entry.request) &&
        integer(entry.seq) &&
        entry.seq > previous &&
        entry.seq <= headSeq,
      INVALID,
    );
    previous = entry.seq;
    return { request: entry.request, seq: entry.seq };
  });
}

function readLegacyHandledDuplicate(value: unknown): LegacyHandledDuplicate | undefined {
  if (value === undefined) {
    return undefined;
  }
  ensure(
    isRecord(value) &&
      exactKeys(value, "recipientReceiptId,survivorId,survivorSeq") &&
      isCanonicalUuid(value.recipientReceiptId) &&
      isCanonicalUuid(value.survivorId) &&
      integer(value.survivorSeq),
    INVALID,
  );
  return {
    recipientReceiptId: value.recipientReceiptId,
    survivorId: value.survivorId,
    survivorSeq: value.survivorSeq,
  };
}

function readArchiveWorkerRoute(value: unknown): ArchiveWorkerRoute | undefined {
  if (value === undefined) {
    return undefined;
  }
  ensure(
    isRecord(value) &&
      exactKeys(value, "evidence,evidenceSha256,parentReceiptId,parentReceiptSeq,target") &&
      typeof value.evidence === "string" &&
      REF.test(value.evidence) &&
      digest(value.evidenceSha256) &&
      isCanonicalUuid(value.parentReceiptId) &&
      integer(value.parentReceiptSeq) &&
      isCanonicalUuid(value.target),
    INVALID,
  );
  return {
    evidence: value.evidence,
    evidenceSha256: value.evidenceSha256,
    parentReceiptId: value.parentReceiptId,
    parentReceiptSeq: value.parentReceiptSeq,
    target: value.target,
  };
}

function readReviewOpenReferences(
  value: unknown,
  head: number,
): readonly ReviewOpenReference[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  ensure(Array.isArray(value) && value.length > 0, INVALID);
  let latest = 0;
  return value.map((reference: unknown) => {
    ensure(
      isRecord(reference) &&
        exactKeys(reference, "index,seq") &&
        integer(reference.index, 0) &&
        integer(reference.seq) &&
        reference.seq > latest &&
        reference.seq <= head,
      INVALID,
    );
    latest = reference.seq;
    return { index: reference.index, seq: reference.seq };
  });
}

function readDeclineReference(value: unknown): DeclineReference | undefined {
  if (value === undefined) {
    return undefined;
  }
  ensure(
    isRecord(value) &&
      exactKeys(value, "promptSeq,replySeq") &&
      integer(value.promptSeq) &&
      integer(value.replySeq) &&
      value.promptSeq < value.replySeq,
    INVALID,
  );
  return { promptSeq: value.promptSeq, replySeq: value.replySeq };
}

/** The exact routing link on a legacy import already terminal at its original sequence. */
export function importedWorkerTarget(event: StoredEvent): string | undefined {
  return event.payload.state === "superseded" ? archiveWorkerTarget(event) : undefined;
}

/** Read an import's single recorded route without asserting delivery to the target. */
export function archiveWorkerTarget(event: StoredEvent): string | undefined {
  const { links } = event.payload;
  if (event.kind !== "msg.imported" || !Array.isArray(links)) {
    return undefined;
  }
  const [link] = links;
  return links.length === 1 &&
    isRecord(link) &&
    exactKeys(link, "kind,ref") &&
    link.kind === "worker-target" &&
    isCanonicalUuid(link.ref)
    ? link.ref
    : undefined;
}

function cohortBytes(path: string): Buffer {
  try {
    ensure(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path, PATH_INVALID);
    const before = lstatSync(path);
    ensure(before.isFile() && before.nlink === 1, PATH_INVALID);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      ensure(
        opened.isFile() &&
          opened.nlink === 1 &&
          opened.dev === before.dev &&
          opened.ino === before.ino,
        PATH_INVALID,
      );
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new StoreError(PATH_INVALID);
  }
}

/** Read a request artifact bound to the approved raw bytes. It authorizes no activation. */
export function readClosedHistoryCohort(path: string, expectedSha256: string): ClosedHistoryCohort {
  ensure(digest(expectedSha256), INVALID);
  const bytes = cohortBytes(path);
  const actualSha256 = sha256(bytes);
  ensure(actualSha256 === expectedSha256, "closed-history-cohort-digest-mismatch");
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    ) as unknown;
  } catch {
    throw new StoreError(INVALID);
  }
  ensure(
    isRecord(value) &&
      exactKeys(
        value,
        [
          ...COHORT_KEYS,
          ...(value.legacyArchive === true ? ["legacyArchive"] : []),
          ...(value.archiveWorkChain === true ? ["archiveWorkChain"] : []),
        ]
          .sort()
          .join(","),
      ) &&
      value.schema === 1 &&
      value.state === STATE &&
      isRecord(value.head) &&
      exactKeys(value.head, "hash,seq") &&
      integer(value.head.seq) &&
      digest(value.head.hash) &&
      integer(value.registryRevision) &&
      value.window === (value.archiveWorkChain === true ? 0 : WINDOW) &&
      integer(value.count, 0) &&
      Array.isArray(value.originals) &&
      value.originals.length === value.count,
    INVALID,
  );
  const head = { hash: value.head.hash, seq: value.head.seq };
  const legacyArchive = value.legacyArchive === true;
  const archiveWorkChain = value.archiveWorkChain === true;
  ensure(!archiveWorkChain || legacyArchive, INVALID);
  const originals: CohortOriginal[] = [];
  const ids = new Set<string>();
  const sequences = new Set<number>();
  for (const entry of value.originals as unknown[]) {
    ensure(isRecord(entry), INVALID);
    const decline = readDeclineReference(entry.archiveDecline);
    const reviewOpen = readReviewOpenReferences(entry.archiveReviewOpen, head.seq);
    const workCitation = readWorkCitation(entry.archiveWorkCitation, head.seq);
    const archiveRoute = readArchiveWorkerRoute(entry.archiveWorkerRoute);
    const requests = entry.closedRequestReferences;
    const token = entry.legacyCompleteToken;
    const target = entry.legacyWorkerTarget;
    const duplicate = readLegacyHandledDuplicate(entry.legacyHandledDuplicate);
    ensure(token === undefined || token === true, INVALID);
    ensure(target === undefined || isCanonicalUuid(target), INVALID);
    const legacy = requests !== undefined || token === true || target !== undefined;
    ensure(
      !legacyArchive || (!legacy && duplicate === undefined && isCanonicalUuid(entry.id)),
      INVALID,
    );
    ensure(
      archiveRoute === undefined ||
        (legacyArchive &&
          integer(entry.closeSeq) &&
          archiveRoute.parentReceiptSeq > entry.closeSeq &&
          archiveRoute.parentReceiptSeq <= head.seq),
      INVALID,
    );
    ensure(reviewOpen === undefined || legacyArchive, INVALID);
    ensure(
      (workCitation === undefined || archiveWorkChain) &&
        (!archiveWorkChain ||
          (archiveRoute === undefined && decline === undefined && entry.disposition === "handled")),
      INVALID,
    );
    ensure(
      decline === undefined ||
        (legacyArchive &&
          integer(entry.originalSeq) &&
          integer(entry.closeSeq) &&
          entry.originalSeq < decline.promptSeq &&
          decline.replySeq < entry.closeSeq),
      INVALID,
    );
    ensure(
      duplicate === undefined ||
        (!legacy &&
          value.count === 1 &&
          isCanonicalUuid(entry.id) &&
          duplicate.survivorId !== entry.id &&
          integer(entry.originalSeq) &&
          duplicate.survivorSeq < entry.originalSeq),
      INVALID,
    );
    const keys = [
      ...(decline === undefined ? [] : ["archiveDecline"]),
      ...(reviewOpen === undefined ? [] : ["archiveReviewOpen"]),
      ...(archiveRoute === undefined ? [] : ["archiveWorkerRoute"]),
      ...(workCitation === undefined ? [] : ["archiveWorkCitation"]),
      "bodySha256",
      "closeSeq",
      ...(requests === undefined ? [] : ["closedRequestReferences"]),
      "disposition",
      "id",
      ...(token === true ? ["legacyCompleteToken"] : []),
      ...(duplicate === undefined ? [] : ["legacyHandledDuplicate"]),
      ...(target === undefined ? [] : ["legacyWorkerTarget"]),
      "originalSeq",
      "owner",
    ];
    ensure(
      exactKeys(entry, keys.sort().join(",")) &&
        typeof entry.id === "string" &&
        REF.test(entry.id) &&
        typeof entry.owner === "string" &&
        ROLE.test(entry.owner) &&
        integer(entry.originalSeq) &&
        integer(entry.closeSeq) &&
        (legacyArchive
          ? entry.originalSeq <= entry.closeSeq
          : duplicate !== undefined
            ? entry.originalSeq === entry.closeSeq && entry.disposition === "handled"
            : legacy
              ? entry.originalSeq === entry.closeSeq && entry.disposition === "superseded"
              : entry.originalSeq < entry.closeSeq) &&
        entry.closeSeq <= head.seq &&
        (entry.disposition === "handled" || entry.disposition === "superseded") &&
        digest(entry.bodySha256) &&
        !ids.has(entry.id) &&
        !sequences.has(entry.originalSeq) &&
        !sequences.has(entry.closeSeq),
      INVALID,
    );
    ids.add(entry.id);
    sequences.add(entry.originalSeq);
    sequences.add(entry.closeSeq);
    const closedRequestReferences = readRequestReferences(requests, entry.originalSeq, head.seq);
    originals.push({
      ...(decline === undefined ? {} : { archiveDecline: decline }),
      ...(reviewOpen === undefined ? {} : { archiveReviewOpen: reviewOpen }),
      ...(archiveRoute === undefined ? {} : { archiveWorkerRoute: archiveRoute }),
      ...(workCitation === undefined ? {} : { archiveWorkCitation: workCitation }),
      bodySha256: entry.bodySha256,
      closeSeq: entry.closeSeq,
      ...(closedRequestReferences === undefined ? {} : { closedRequestReferences }),
      disposition: entry.disposition,
      id: entry.id,
      originalSeq: entry.originalSeq,
      owner: entry.owner,
      ...(token === true ? { legacyCompleteToken: token } : {}),
      ...(duplicate === undefined ? {} : { legacyHandledDuplicate: duplicate }),
      ...(target === undefined ? {} : { legacyWorkerTarget: target }),
    });
  }
  ensure(
    !archiveWorkChain || originals.some((entry) => entry.archiveWorkCitation !== undefined),
    INVALID,
  );
  return {
    ...(archiveWorkChain ? { archiveWorkChain: true } : {}),
    count: value.count,
    head,
    ...(legacyArchive ? { legacyArchive: true } : {}),
    originals,
    registryRevision: value.registryRevision,
    schema: 1,
    sha256: actualSha256,
    state: STATE,
    window: archiveWorkChain ? 0 : WINDOW,
  };
}

/** Check the parent owner's exact route custody receipt. Its evidence is part of cohort approval. */
function verifiedArchiveWorkerRoute(
  events: readonly StoredEvent[],
  original: StoredEvent,
  entry: CohortOriginal,
  route: ArchiveWorkerRoute,
): boolean {
  const receipt = events[route.parentReceiptSeq - 1];
  const payload = receipt?.payload;
  return (
    archiveWorkerTarget(original) === route.target &&
    receipt?.kind === "msg.sent" &&
    receipt.key === `msg.sent:${route.parentReceiptId}` &&
    receipt.actor.role === entry.owner &&
    isCanonicalUuid(receipt.actor.nativeId) &&
    receipt.actor.worker === undefined &&
    payload?.id === route.parentReceiptId &&
    payload.from === entry.owner &&
    typeof payload.body === "string" &&
    payload.bodySha256 === sha256(payload.body) &&
    Array.isArray(payload.links) &&
    payload.links.some(
      (link) => isRecord(link) && link.kind === "evidence" && link.ref === route.evidence,
    )
  );
}

function reviewOpenObservation(event: StoredEvent | undefined) {
  if (event?.kind !== "review.brief") {
    return undefined;
  }
  const { appId: game, open, result, slot } = event.payload;
  if (
    event.actor.role !== "delivery-kit" ||
    event.actor.nativeId !== null ||
    event.actor.worker !== undefined ||
    typeof game !== "string" ||
    !integer(slot, 0) ||
    event.key !== `review.brief:${game}:${slot}` ||
    !Array.isArray(open) ||
    !isRecord(result) ||
    result.status !== "delivered"
  ) {
    return undefined;
  }
  return { game, open, seq: event.seq, slot };
}

/** Match the review service's newest-slot ordering, with journal sequence as the tiebreaker. */
function latestScheduledReviews(events: readonly StoredEvent[]): ReadonlyMap<string, StoredEvent> {
  const latest = new Map<string, StoredEvent>();
  for (const event of events) {
    const { appId: game, slot } = event.payload;
    if (event.kind !== "review.brief" || typeof game !== "string" || !integer(slot, 0)) {
      continue;
    }
    const priorSlot = latest.get(game)?.payload.slot;
    if (typeof priorSlot !== "number" || slot >= priorSlot) {
      latest.set(game, event);
    }
  }
  return latest;
}

function verifiedHistoricalReviewOpen(
  events: readonly StoredEvent[],
  latest: ReturnType<typeof latestScheduledReviews>,
  entry: CohortOriginal,
  references: readonly ReviewOpenReference[],
): boolean {
  return references.every(({ index, seq }) => {
    const observation = reviewOpenObservation(events[seq - 1]);
    if (
      observation === undefined ||
      seq <= entry.originalSeq ||
      observation.open[index] !== entry.id
    ) {
      return false;
    }
    const current = reviewOpenObservation(latest.get(observation.game));
    return (
      current !== undefined &&
      current.seq > seq &&
      current.slot > observation.slot &&
      !current.open.includes(entry.id)
    );
  });
}

/** Use the message-decision reader to verify the exact original, prompt and terminal decline. */
function verifiedTerminalDecline(
  events: readonly StoredEvent[],
  original: StoredEvent,
  entry: CohortOriginal,
  { promptSeq, replySeq }: DeclineReference,
): boolean {
  const { from } = original.payload;
  const prompt = events[promptSeq - 1];
  const reply = events[replySeq - 1];
  if (typeof from !== "string" || prompt?.payload.status !== "pending" || reply === undefined) {
    return false;
  }
  const receipts = new Map([
    [prompt.key, prompt],
    [reply.key, reply],
  ]);
  const decision = messageDecision(
    { event: (key) => receipts.get(key) },
    {
      bodySha256: entry.bodySha256,
      from,
      id: entry.id,
      open: false,
      sentSeq: original.seq,
      to: entry.owner,
    },
    true,
  );
  return (
    decision?.status === "declined" &&
    decision.userReply !== undefined &&
    decision.userReply !== decision.promptRef
  );
}

function archiveClosure(
  events: readonly StoredEvent[],
  original: StoredEvent,
  close: StoredEvent | undefined,
  entry: CohortOriginal,
) {
  const provenance = original.payload.legacy;
  if (original.kind === "msg.imported") {
    if (!isRecord(provenance) || provenance.source !== "transport") {
      return false;
    }
    if (close === original) {
      return original.payload.state === entry.disposition;
    }
  } else {
    const links = original.payload.links;
    if (
      !Array.isArray(links) ||
      links.length !== 1 ||
      !isRecord(links[0]) ||
      links[0].kind !== "source" ||
      !isCanonicalUuid(links[0].ref)
    ) {
      return false;
    }
    const ref = links[0].ref;
    const target = events.find(
      ({ kind, payload }) => (kind === "msg.imported" || kind === "msg.sent") && payload.id === ref,
    );
    const targetClose = events.find(({ key }) => key === `msg.closed:${ref}`);
    if (
      target === undefined ||
      target.seq >= original.seq ||
      targetClose?.kind !== "msg.closed" ||
      targetClose.seq <= target.seq ||
      targetClose.payload.id !== ref ||
      targetClose.payload.state !== "handled" ||
      targetClose.actor.role !== target.payload.to ||
      !isCanonicalUuid(targetClose.actor.nativeId) ||
      targetClose.actor.worker !== undefined
    ) {
      return false;
    }
  }
  return (
    close?.kind === "msg.closed" &&
    close.key === `msg.closed:${entry.id}` &&
    close.payload.id === entry.id &&
    close.payload.state === entry.disposition &&
    close.actor.role === entry.owner &&
    isCanonicalUuid(close.actor.nativeId) &&
    close.actor.worker === undefined
  );
}

/** Verify exact original and terminal receipts on an already restored journal. */
export function verifyClosedHistoryCohort(
  cohort: ClosedHistoryCohort,
  events: readonly StoredEvent[],
  registryRevision: number,
): ReadonlyMap<string, ClosedHistoryOriginalApproval> {
  ensure(
    integer(registryRevision) &&
      registryRevision >= cohort.registryRevision &&
      events[cohort.head.seq - 1]?.hash === cohort.head.hash,
    BASELINE_MISMATCH,
  );
  const originals = new Map(cohort.originals.map((entry) => [entry.id, entry]));
  const requestClosures = cohort.originals.some(
    ({ closedRequestReferences }) => closedRequestReferences !== undefined,
  )
    ? authenticatedRequestClosures(events)
    : new Map();
  let previous = GENESIS;
  for (const [index, event] of events.entries()) {
    ensure(
      event.seq === index + 1 && event.prevHash === previous && digest(event.hash),
      BASELINE_MISMATCH,
    );
    previous = event.hash;
    const id = event.payload.id;
    const entry = typeof id === "string" ? originals.get(id) : undefined;
    if (entry === undefined) {
      continue;
    }
    if (event.kind === "msg.sent" || event.kind === "msg.imported") {
      ensure(event.seq === entry.originalSeq, ENTRY_MISMATCH);
    } else if (event.kind === "msg.closed") {
      ensure(event.seq === entry.closeSeq, ENTRY_MISMATCH);
    }
  }
  const latest = cohort.originals.some(({ archiveReviewOpen }) => archiveReviewOpen !== undefined)
    ? latestScheduledReviews(events)
    : new Map<string, StoredEvent>();
  for (const entry of cohort.originals) {
    const original = events[entry.originalSeq - 1];
    const close = events[entry.closeSeq - 1];
    const body = original?.payload.body;
    const {
      closedRequestReferences,
      legacyCompleteToken,
      legacyHandledDuplicate,
      legacyWorkerTarget,
    } = entry;
    const legacy =
      closedRequestReferences !== undefined ||
      legacyCompleteToken === true ||
      legacyWorkerTarget !== undefined;
    ensure(
      (original?.kind === "msg.sent" || original?.kind === "msg.imported") &&
        original.payload.id === entry.id &&
        original.payload.to === entry.owner &&
        original.payload.bodySha256 === entry.bodySha256 &&
        (body === undefined || (typeof body === "string" && sha256(body) === entry.bodySha256)) &&
        (cohort.legacyArchive === true
          ? typeof body === "string" &&
            (cohort.archiveWorkChain === true
              ? handledNativeOriginal(original, close) &&
                (entry.archiveWorkCitation === undefined ||
                  verifiedWorkCitation(events, original, close, entry.archiveWorkCitation))
              : archiveClosure(events, original, close, entry)) &&
            (entry.archiveWorkerRoute === undefined ||
              verifiedArchiveWorkerRoute(events, original, entry, entry.archiveWorkerRoute)) &&
            (entry.archiveReviewOpen === undefined ||
              verifiedHistoricalReviewOpen(events, latest, entry, entry.archiveReviewOpen)) &&
            (entry.archiveDecline === undefined ||
              verifiedTerminalDecline(events, original, entry, entry.archiveDecline))
          : legacyHandledDuplicate !== undefined
            ? close === original &&
              verifiedLegacyHandledDuplicate(events, original, legacyHandledDuplicate)
            : legacy
              ? close === original &&
                original.kind === "msg.imported" &&
                entry.disposition === "superseded" &&
                original.payload.state === "superseded" &&
                (closedRequestReferences === undefined ||
                  (typeof body === "string" &&
                    closedRequestReferences.every(
                      (reference) =>
                        historicalRequestReference(
                          requestClosures,
                          entry.id,
                          reference,
                          cohort.head.seq,
                        ) !== undefined,
                    ))) &&
                (!legacyCompleteToken ||
                  (isRecord(original.payload.legacy) && hasLegacyCompleteToken(original))) &&
                (legacyWorkerTarget === undefined ||
                  importedWorkerTarget(original) === legacyWorkerTarget)
              : close?.kind === "msg.closed" &&
                close.payload.id === entry.id &&
                close.actor.role === entry.owner &&
                close.payload.state === entry.disposition),
      ENTRY_MISMATCH,
    );
  }
  return new Map(
    cohort.originals.map(
      ({
        archiveDecline,
        archiveReviewOpen,
        archiveWorkCitation,
        archiveWorkerRoute,
        closedRequestReferences,
        id,
        legacyCompleteToken,
        legacyHandledDuplicate,
        legacyWorkerTarget,
      }) => [
        id,
        {
          ...(cohort.legacyArchive === true ? { legacyArchive: true } : {}),
          ...(archiveDecline === undefined ? {} : { archiveDecline }),
          ...(archiveReviewOpen === undefined ? {} : { archiveReviewOpen }),
          ...(archiveWorkCitation === undefined ? {} : { archiveWorkCitation }),
          ...(cohort.archiveWorkChain === true ? { archiveWorkChain: true } : {}),
          ...(closedRequestReferences === undefined ? {} : { closedRequestReferences }),
          ...(legacyCompleteToken === true ? { legacyCompleteToken } : {}),
          ...(legacyHandledDuplicate === undefined ? {} : { legacyHandledDuplicate }),
          ...(archiveWorkerRoute === undefined
            ? legacyWorkerTarget === undefined
              ? {}
              : { legacyWorkerTarget }
            : { legacyWorkerTarget: archiveWorkerRoute.target }),
        },
      ],
    ),
  );
}
