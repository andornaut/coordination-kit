import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { Handler } from "../../core/cli/io.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { fsyncDirectory, readJson } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { systemGit } from "../../core/git.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { registry, type StoreServiceContext } from "../../store/context.ts";
import { legacyStorePath, storeRoot } from "../../store/db.ts";
import { canonicalJson, REF, sha256 } from "../../store/eventCodec.ts";
import { fileAuthority } from "../../store/files/authority.ts";
import type { CheckpointHead } from "../../store/files/compaction/checkpoint.ts";
import { qualifyClosedHistory } from "../../store/files/compaction/closedHistory.ts";
import {
  readClosedHistoryCohort,
  verifyClosedHistoryCohort,
} from "../../store/files/compaction/closedHistoryCohort.ts";
import { verifyClosedHistoryReplay } from "../../store/files/compaction/closedHistoryReplay.ts";
import {
  fileCheckpointCandidate,
  fileCheckpointJournal,
  type FileCheckpointQualifier,
  fileCheckpointQualifier,
  type FileCheckpointSource,
  prepareFileCheckpoint,
  readFileCheckpointSource,
  selectFileCheckpoint,
  sourceHead,
} from "../../store/files/compaction/generation.ts";
import type { CompactionScope } from "../../store/files/compaction/plan.ts";
import {
  cancelFileJournalReservation,
  type FileJournalReservationRequest,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournal,
} from "../../store/files/journal.ts";
import { MESSAGE_ID } from "../../store/messages/messages.ts";
import { resolveCaller } from "../../store/sessions/identity.ts";
import { requirePermission } from "../../store/sessions/permissions.ts";
import { ReasonedStoreError, ROLE, type StoredEvent, StoreError } from "../../store/types.ts";
import { callerOf, required, text, Usage, type Values } from "../args.ts";
import { storeVerb } from "./context.ts";

export const CLOSED_HISTORY_PLAN_OPTIONS = {
  "closed-history": { type: "string" },
  cohort: { type: "string" },
  "cohort-sha256": { type: "string" },
  restore: { type: "string" },
} as const;

export const COMPACTION_PREPARE_OPTIONS = {
  ...CLOSED_HISTORY_PLAN_OPTIONS,
  evidence: { type: "string" },
  "native-id": { type: "string" },
  receipt: { type: "string" },
} as const;

export const COMPACTION_ACTIVATE_OPTIONS = {
  ...COMPACTION_PREPARE_OPTIONS,
  approval: { type: "string" },
  id: { type: "string" },
} as const;

export const COMPACTION_RESERVATION_OPTIONS = {
  "head-hash": { type: "string" },
  "head-seq": { type: "string" },
  id: { type: "string" },
  "native-id": { type: "string" },
  "registry-revision": { type: "string" },
} as const;

export const COMPACTION_CANCEL_OPTIONS = {
  ...COMPACTION_RESERVATION_OPTIONS,
  nonce: { type: "string" },
} as const;

const HEX = /^[a-f0-9]{64}$/;

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

function canonicalPath(path: string, parent = path): string {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(parent) !== parent) {
    throw new StoreError("compaction-path-invalid");
  }
  return path;
}

function externalPath(path: string, ...roots: string[]): string {
  if (roots.some((root) => contains(root, path) || contains(path, root))) {
    throw new StoreError("compaction-path-overlap");
  }
  return path;
}

function independentRestore(path: string): void {
  if (
    !lstatSync(path).isDirectory() ||
    readdirSync(path, { recursive: true, withFileTypes: true }).some(
      (entry) =>
        !entry.isDirectory() &&
        (!entry.isFile() || lstatSync(resolve(entry.parentPath, entry.name)).nlink !== 1),
    )
  ) {
    throw new StoreError("compaction-restore-not-independent");
  }
}

function regularJson(path: string): unknown {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1 || realpathSync(path) !== path) {
    throw new StoreError("compaction-record-path-invalid");
  }
  return readJson(path);
}

function writeReceipt(path: string, value: unknown): void {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new StoreError("compaction-receipt-exists");
    }
    throw error;
  }
  try {
    writeFileSync(fd, `${canonicalJson(value)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDirectory(dirname(path));
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function reference(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function messageProof(input: unknown, events: readonly StoredEvent[]): string {
  if (
    !isRecord(input) ||
    Object.keys(input).sort().join(",") !== "closeSeq,id,owner,replacement" ||
    !positive(input.closeSeq) ||
    !reference(input.id, MESSAGE_ID) ||
    !reference(input.owner, ROLE) ||
    !reference(input.replacement, REF)
  ) {
    throw new StoreError("compaction-message-evidence-invalid");
  }
  const close = events[input.closeSeq - 1];
  if (
    close?.seq !== input.closeSeq ||
    close.kind !== "msg.closed" ||
    close.actor.role !== input.owner ||
    close.payload.id !== input.id ||
    (close.payload.state !== "handled" && close.payload.state !== "superseded") ||
    !Array.isArray(close.payload.evidence) ||
    !close.payload.evidence.includes(input.replacement)
  ) {
    throw new StoreError("compaction-message-replacement-unverified");
  }
  return input.id;
}

function evidence(path: string, events: readonly StoredEvent[]) {
  const value = regularJson(path);
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(",") !==
      "head,messages,registryRevision,routineEventSequences,schema" ||
    value.schema !== 1 ||
    !isRecord(value.head) ||
    Object.keys(value.head).sort().join(",") !== "hash,seq" ||
    !positive(value.head.seq) ||
    !reference(value.head.hash, HEX) ||
    !positive(value.registryRevision) ||
    !Array.isArray(value.messages) ||
    !Array.isArray(value.routineEventSequences) ||
    !value.routineEventSequences.every(positive)
  ) {
    throw new StoreError("compaction-evidence-invalid");
  }
  const messageIds = new Set(value.messages.map((record: unknown) => messageProof(record, events)));
  const routineEventSequences = new Set(value.routineEventSequences);
  if (
    messageIds.size !== value.messages.length ||
    routineEventSequences.size !== value.routineEventSequences.length
  ) {
    throw new StoreError("compaction-evidence-duplicate");
  }
  return {
    digest: sha256(canonicalJson(value)),
    selectors: {
      head: { hash: value.head.hash, seq: value.head.seq },
      messageIds,
      registryRevision: value.registryRevision,
      routineEventSequences,
    },
  };
}

function maintainer(context: StoreServiceContext, values: Values) {
  const roles = registry(context);
  const actor = resolveCaller(roles, context.env, callerOf(values));
  requirePermission(context.layout, roles, actor, "store:maintain");
  return roles;
}

function files(context: StoreServiceContext) {
  const { layout } = context;
  const source = fileAuthority(systemGit(context.env), layout, legacyStorePath(layout));
  if (source === null) {
    throw new StoreError("compaction-file-authority-required");
  }
  return source;
}

function maintenanceLock<T>(
  context: StoreServiceContext,
  values: Values,
  action: (roles: ReturnType<typeof maintainer>) => T,
): T {
  maintainer(context, values);
  return withLock(context.layout.registryLock, () => action(maintainer(context, values)), {
    readOnly: true,
    timeoutSeconds: 5,
  });
}

function expectedReservation(values: Values): FileJournalReservationRequest {
  const id = required(values, "id");
  const hash = required(values, "head-hash");
  const sequence = required(values, "head-seq");
  const revision = required(values, "registry-revision");
  const seq = Number(sequence);
  const registryRevision = Number(revision);
  if (
    !isCanonicalUuid(id) ||
    !HEX.test(hash) ||
    String(seq) !== sequence ||
    !positive(seq) ||
    String(registryRevision) !== revision ||
    !positive(registryRevision)
  ) {
    throw new StoreError("compaction-reservation-invalid");
  }
  return { head: { hash, seq }, id, registryRevision };
}

function reservationCommand(cancel: boolean): Handler {
  return storeVerb(
    cancel ? "store compaction-cancel" : "store compaction-reserve",
    cancel ? COMPACTION_CANCEL_OPTIONS : COMPACTION_RESERVATION_OPTIONS,
    (context, values) =>
      maintenanceLock(context, values, ({ revision }) => {
        const reservation = expectedReservation(values);
        const { baseline, path } = fileCheckpointJournal(files(context).path);
        if (cancel) {
          const nonce = required(values, "nonce");
          const acquired = { ...reservation, nonce };
          const released = cancelFileJournalReservation(path, acquired, baseline);
          return { ...acquired, released, reserved: false, schema: 1 };
        }
        if (revision !== reservation.registryRevision) {
          throw new StoreError("compaction-registry-changed");
        }
        return { ...reserveFileJournal(path, reservation, baseline), reserved: true, schema: 1 };
      }),
  );
}

export const compactionReserve = reservationCommand(false);
export const compactionCancel = reservationCommand(true);

function restoreSource(context: StoreServiceContext, values: Values) {
  const { layout } = context;
  const source = files(context);
  const { path, receipt: cutover } = source;
  const excluded = [layout.root, storeRoot(layout)];
  const restored = externalPath(canonicalPath(required(values, "restore")), ...excluded);
  independentRestore(restored);
  if (
    readFileJournalReservation(restored) !== undefined ||
    readFileJournalReservation(fileCheckpointJournal(restored).path) !== undefined
  ) {
    throw new StoreError("compaction-restore-reserved");
  }
  const restoredSource = readFileCheckpointSource(restored);
  return { cutover, excluded, path, restored, restoredSource };
}

function registeredScope(context: StoreServiceContext): CompactionScope {
  const { revision, roles } = registry(context);
  return {
    registeredGames: new Set(Object.keys(context.layout.config.games)),
    registeredRoles: new Set(Object.keys(roles)),
    registryRevision: revision,
  };
}

function closedHistoryInput(values: Values) {
  const approval = required(values, "closed-history");
  if (!reference(approval, REF)) {
    throw new StoreError("closed-history-approval-invalid");
  }
  const cohort = readClosedHistoryCohort(
    required(values, "cohort"),
    required(values, "cohort-sha256"),
  );
  return { approval, cohort };
}

function reviewedClosedHistory(
  restoredSource: FileCheckpointSource,
  scope: CompactionScope,
  cutover: ReturnType<typeof files>["receipt"],
  { approval, cohort }: ReturnType<typeof closedHistoryInput>,
) {
  const approved = verifyClosedHistoryCohort(cohort, restoredSource.events, scope.registryRevision);
  const plan = qualifyClosedHistory(restoredSource, scope, cutover.head, approved);
  const selectors = {
    head: plan.head,
    messageIds: new Set(plan.selected),
    registryRevision: plan.registryRevision,
    routineEventSequences: new Set<number>(),
  };
  const proof =
    plan.selected.length === 0
      ? null
      : {
          approval,
          baseHead: plan.head,
          cohortSha256: cohort.sha256,
          cutoverId: cutover.id,
          kind: "closed-history" as const,
          registryRevision: plan.registryRevision,
          schema: 3 as const,
          selected: plan.selected,
        };
  return { approved, cohortSha256: cohort.sha256, plan, proof, selectors };
}

export function closedHistoryPlan(context: StoreServiceContext, values: Values) {
  const input = closedHistoryInput(values);
  const { cutover, restoredSource } = restoreSource(context, values);
  const scope = registeredScope(context);
  const { cohortSha256, plan, proof, selectors } = reviewedClosedHistory(
    restoredSource,
    scope,
    cutover,
    input,
  );
  let replay = null;
  if (proof !== null) {
    const candidate = fileCheckpointCandidate(
      restoredSource,
      { ...scope, verifiedEvidence: selectors },
      cutover.head,
    );
    replay = verifyClosedHistoryReplay(
      restoredSource,
      candidate.checkpoint,
      candidate.receipt,
      plan.selected,
    );
  }
  if (registry(context).revision !== scope.registryRevision) {
    throw new StoreError("compaction-registry-changed");
  }
  return {
    ...plan,
    cohortSha256,
    evidence: proof,
    kind: "closed-history-compaction-plan",
    replay,
    schema: 1,
  };
}

/**
 * Qualify the approved closed-history selection at a source's head: every selected original must
 * still pass the planner over the full history, and replay must stay state equivalent.
 */
function closedHistoryQualifier(
  readScope: () => CompactionScope,
  anchor: CheckpointHead,
  approved: ReadonlySet<string>,
  selected: readonly string[],
): FileCheckpointQualifier {
  const candidate = fileCheckpointQualifier(readScope, anchor);
  return (source) => {
    const qualified = new Set(qualifyClosedHistory(source, readScope(), anchor, approved).selected);
    if (selected.some((id) => !qualified.has(id))) {
      throw new StoreError("checkpoint-selection-unqualified");
    }
    const built = candidate(source);
    verifyClosedHistoryReplay(source, built.checkpoint, built.receipt, selected);
    return built;
  };
}

/** The exact approved selection: message IDs with body digests and routine events with hashes. */
function selectionDigest(
  events: readonly StoredEvent[],
  { messageIds, routineEventSequences }: NonNullable<CompactionScope["verifiedEvidence"]>,
): string {
  const originals = new Map<unknown, StoredEvent>(
    events
      .filter(({ kind }) => kind === "msg.sent" || kind === "msg.imported")
      .map((event) => [event.payload.id, event]),
  );
  const body = (id: string) => originals.get(id)?.payload.body;
  return sha256(
    canonicalJson({
      messages: [...messageIds].sort().map((id) => {
        const text = body(id);
        return { bodySha256: typeof text === "string" ? sha256(text) : null, id };
      }),
      routineEvents: [...routineEventSequences]
        .sort((left, right) => left - right)
        .map((seq) => ({ hash: events[seq - 1]?.hash ?? null, seq })),
    }),
  );
}

function sameHead(left: CheckpointHead, right: CheckpointHead): boolean {
  return left.seq === right.seq && left.hash === right.hash;
}

function operation(context: StoreServiceContext, values: Values) {
  const { layout } = context;
  const file = required(values, "receipt");
  const proofPath = required(values, "evidence");
  const closedHistory =
    text(values, "closed-history") === undefined ? undefined : closedHistoryInput(values);
  if (
    closedHistory === undefined &&
    (values.cohort !== undefined || values["cohort-sha256"] !== undefined)
  ) {
    throw new Usage();
  }
  const { cutover, excluded, path, restored, restoredSource } = restoreSource(context, values);
  externalPath(canonicalPath(file, dirname(file)), ...excluded, restored);
  let initial: ReturnType<typeof evidence>;
  let review: ReturnType<typeof reviewedClosedHistory> | undefined;
  if (closedHistory === undefined) {
    initial = evidence(proofPath, restoredSource.events);
  } else {
    externalPath(canonicalPath(proofPath), ...excluded, restored);
    const supplied = regularJson(proofPath);
    review = reviewedClosedHistory(
      restoredSource,
      registeredScope(context),
      cutover,
      closedHistory,
    );
    if (review.proof === null || canonicalJson(supplied) !== canonicalJson(review.proof)) {
      throw new StoreError("closed-history-evidence-mismatch");
    }
    initial = { digest: sha256(canonicalJson(supplied)), selectors: review.selectors };
  }
  // Evidence binds the restore head, the base head the user approves.
  const baseHead = sourceHead(restoredSource);
  if (!sameHead(initial.selectors.head, baseHead)) {
    throw new StoreError("checkpoint-evidence-mismatch");
  }
  function scope(): CompactionScope {
    const digest = sha256(canonicalJson(regularJson(proofPath)));
    const { revision, roles } = maintainer(context, values);
    if (digest !== initial.digest || initial.selectors.registryRevision !== revision) {
      throw new StoreError("compaction-evidence-changed");
    }
    return {
      registeredGames: new Set(Object.keys(layout.config.games)),
      registeredRoles: new Set(Object.keys(roles)),
      registryRevision: revision,
      verifiedEvidence: initial.selectors,
    };
  }
  const qualify =
    review === undefined
      ? fileCheckpointQualifier(scope, cutover.head)
      : closedHistoryQualifier(scope, cutover.head, review.approved, review.plan.selected);
  return {
    baseHead,
    cutover,
    file,
    initial,
    path,
    qualify,
    restored,
    scope,
    selectionDigest: selectionDigest(restoredSource.events, initial.selectors),
  };
}

function receiptMetadata(
  {
    baseHead,
    cutover,
    initial,
    restored,
    selectionDigest: selection,
  }: ReturnType<typeof operation>,
  id: string,
  restoreDigest: string,
) {
  return {
    baseHead,
    cutoverId: cutover.id,
    evidenceDigest: initial.digest,
    id,
    registryRevision: initial.selectors.registryRevision,
    restoreDigest,
    restored,
    schema: 2 as const,
    selectionDigest: selection,
  };
}

export const compactionPrepare: Handler = storeVerb(
  "store compaction-prepare",
  COMPACTION_PREPARE_OPTIONS,
  (context, values) =>
    maintenanceLock(context, values, () => {
      const input = operation(context, values);
      if (readFileJournalFence(fileCheckpointJournal(input.path).path) !== undefined) {
        throw new StoreError("compaction-source-already-fenced");
      }
      const prepared = prepareFileCheckpoint(input.path, input.restored, input.qualify);
      input.scope();
      const record = receiptMetadata(input, prepared.id, prepared.restoreDigest);
      writeReceipt(input.file, record);
      return record;
    }),
);

export const compactionActivate: Handler = storeVerb(
  "store compaction-activate",
  COMPACTION_ACTIVATE_OPTIONS,
  (context, values) => {
    const id = required(values, "id");
    const approval = required(values, "approval");
    if (!isCanonicalUuid(id) || !reference(approval, REF)) {
      throw new StoreError("compaction-activation-invalid");
    }
    return maintenanceLock(context, values, () => {
      const prior = regularJson(required(values, "receipt"));
      if (isRecord(prior) && prior.schema === 1) {
        throw new StoreError("compaction-receipt-unsupported");
      }
      const input = operation(context, values);
      const saved = regularJson(input.file);
      if (!isRecord(saved) || saved.schema !== 2 || !reference(saved.restoreDigest, HEX)) {
        throw new StoreError("compaction-receipt-invalid");
      }
      if (saved.cutoverId !== input.cutover.id) {
        throw new ReasonedStoreError("compaction-custody-changed", "authority");
      }
      const record = receiptMetadata(input, id, saved.restoreDigest);
      if (canonicalJson(saved) !== canonicalJson(record)) {
        throw new StoreError("compaction-receipt-mismatch");
      }
      const { digest, head } = selectFileCheckpoint(
        input.path,
        input.restored,
        {
          baseHead: input.baseHead,
          id,
          registryRevision: record.registryRevision,
          restoreDigest: record.restoreDigest,
        },
        input.qualify,
      );
      return { ...record, approval, checkpoint: { digest, head } };
    });
  },
);
