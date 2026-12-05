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
import { registry, type StoreServiceContext, withStore } from "../../store/context.ts";
import { legacyStorePath, Store, storeRoot } from "../../store/db.ts";
import { canonicalJson, REF, sha256 } from "../../store/eventCodec.ts";
import { fileAuthority } from "../../store/files/authority.ts";
import type { CheckpointHead } from "../../store/files/compaction/checkpoint.ts";
import {
  type ClosedHistoryCohortRule,
  qualifyClosedHistory,
} from "../../store/files/compaction/closedHistory.ts";
import {
  type ClosedHistoryCohort,
  readClosedHistoryCohort,
  verifyClosedHistoryCohort,
} from "../../store/files/compaction/closedHistoryCohort.ts";
import {
  activeClosedHistoryPolicy,
  boundClosedHistoryPolicy,
  closedHistoryPolicyBinding,
  closedHistoryPolicyCohort,
  closedHistoryPolicyScope,
  requirePolicyId,
} from "../../store/files/compaction/closedHistoryPolicy.ts";
import { verifyClosedHistoryReplay } from "../../store/files/compaction/closedHistoryReplay.ts";
import {
  fileCheckpointCandidate,
  fileCheckpointQualifier,
  prepareFileCheckpoint,
  selectFileCheckpoint,
} from "../../store/files/compaction/generation.ts";
import {
  fileCheckpointJournal,
  type FileCheckpointQualifier,
  type FileCheckpointSource,
  readFileCheckpointPreview,
  readFileCheckpointSource,
  sourceHead,
} from "../../store/files/compaction/generationSource.ts";
import { readLegacyArchivedBody } from "../../store/files/compaction/legacyArchiveRead.ts";
import type { CompactionScope } from "../../store/files/compaction/plan.ts";
import {
  cancelFileJournalReservation,
  type FileJournalReservationRequest,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournal,
} from "../../store/files/journal.ts";
import {
  closedHistoryPolicies,
  revokeClosedHistoryPolicy,
  setClosedHistoryPolicy,
} from "../../store/maintenance/compactionPolicy.ts";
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
  policy: { type: "string" },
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

export const COMPACTION_ARCHIVE_READ_OPTIONS = {
  id: { type: "string" },
  "native-id": { type: "string" },
  receipt: { type: "string" },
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

export const COMPACTION_POLICY_SET_OPTIONS = {
  approval: { type: "string" },
  id: { type: "string" },
  "min-age-days": { type: "string" },
  "native-id": { type: "string" },
  scope: { type: "string" },
  window: { type: "string" },
} as const;

export const COMPACTION_POLICY_REVOKE_OPTIONS = {
  approval: { type: "string" },
  id: { type: "string" },
  "native-id": { type: "string" },
} as const;

export const COMPACTION_POLICY_LIST_OPTIONS = {} as const;

const HEX = /^[a-f0-9]{64}$/;

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

export function canonicalPath(path: string, parent = path): string {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(parent) !== parent) {
    throw new StoreError("compaction-path-invalid");
  }
  return path;
}

export function externalPath(path: string, ...roots: string[]): string {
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

export function regularJson(path: string): unknown {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || file.nlink !== 1 || realpathSync(path) !== path) {
    throw new StoreError("compaction-record-path-invalid");
  }
  return readJson(path);
}

export function writeReceipt(path: string, value: unknown): void {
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

function maintainingActor(context: StoreServiceContext, values: Values) {
  const roles = registry(context);
  const actor = resolveCaller(roles, context.env, callerOf(values));
  requirePermission(context.layout, roles, actor, "store:maintain");
  return { actor, roles };
}

function maintainer(context: StoreServiceContext, values: Values) {
  return maintainingActor(context, values).roles;
}

export function compactionFileAuthority(context: StoreServiceContext) {
  const { layout } = context;
  const source = fileAuthority(systemGit(context.env), layout, legacyStorePath(layout));
  if (source === null) {
    throw new StoreError("compaction-file-authority-required");
  }
  return source;
}

export function maintenanceLock<T>(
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
        const { baseline, path } = fileCheckpointJournal(compactionFileAuthority(context).path);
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

function wholeNumber(values: Values, key: string, code: string): number {
  const raw = required(values, key);
  const value = Number(raw);
  if (String(value) !== raw || !Number.isSafeInteger(value)) {
    throw new StoreError(code);
  }
  return value;
}

export const compactionPolicySet: Handler = storeVerb(
  "store compaction-policy-set",
  COMPACTION_POLICY_SET_OPTIONS,
  (context, values) => {
    const { actor, roles } = maintainingActor(context, values);
    const scope = required(values, "scope");
    const target = closedHistoryPolicyScope(scope);
    if (target.kind === "role" && !Object.hasOwn(roles.roles, target.role)) {
      throw new StoreError("compaction-policy-role-unregistered");
    }
    if (target.kind === "app" && !Object.hasOwn(context.layout.config.apps, target.app)) {
      throw new StoreError("compaction-policy-app-unregistered");
    }
    const input = {
      approval: required(values, "approval"),
      id: required(values, "id"),
      minAgeDays: wholeNumber(values, "min-age-days", "compaction-policy-age-invalid"),
      scope,
      window: wholeNumber(values, "window", "compaction-policy-window-invalid"),
    };
    return withStore(context, (store) => ({
      ...setClosedHistoryPolicy(store, actor, input),
      schema: 1,
    }));
  },
);

export const compactionPolicyRevoke: Handler = storeVerb(
  "store compaction-policy-revoke",
  COMPACTION_POLICY_REVOKE_OPTIONS,
  (context, values) => {
    const { actor } = maintainingActor(context, values);
    const input = { approval: required(values, "approval"), id: required(values, "id") };
    return withStore(context, (store) => ({
      ...revokeClosedHistoryPolicy(store, actor, input),
      schema: 1,
    }));
  },
);

export const compactionPolicyList: Handler = storeVerb(
  "store compaction-policy-list",
  COMPACTION_POLICY_LIST_OPTIONS,
  (context) =>
    withStore(context, (store) => ({ policies: closedHistoryPolicies(store), schema: 1 }), {
      createMissing: false,
    }),
);

export function restorePath(context: StoreServiceContext, values: Values) {
  const { layout } = context;
  const source = compactionFileAuthority(context);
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
  return { cutover, excluded, path, restored };
}

function restoreSource(context: StoreServiceContext, values: Values) {
  const location = restorePath(context, values);
  return { ...location, restoredSource: readFileCheckpointSource(location.restored) };
}

function registeredScope(context: StoreServiceContext): CompactionScope {
  const { revision, roles } = registry(context);
  return {
    registeredGames: new Set(Object.keys(context.layout.config.games)),
    registeredRoles: new Set(Object.keys(roles)),
    registryRevision: revision,
  };
}

type ClosedHistoryMode =
  | { readonly kind: "cohort"; readonly approval: string; readonly cohort: ClosedHistoryCohort }
  | { readonly kind: "policy"; readonly id: string };

/** The one-time cohort and approval, or a standing policy in their place; none for ordinary. */
function closedHistoryMode(values: Values): ClosedHistoryMode | undefined {
  const preview = values.preview === true;
  const policy = preview ? required(values, "policy") : text(values, "policy");
  const cohortOptions = ["closed-history", "cohort", "cohort-sha256"].some(
    (name) => values[name] !== undefined,
  );
  if (policy !== undefined) {
    if (cohortOptions || (preview && values.restore !== undefined)) {
      throw new Usage();
    }
    requirePolicyId(policy);
    return { id: policy, kind: "policy" };
  }
  if (text(values, "closed-history") === undefined) {
    if (cohortOptions) {
      throw new Usage();
    }
    return undefined;
  }
  const approval = required(values, "closed-history");
  if (!reference(approval, REF)) {
    throw new StoreError("closed-history-approval-invalid");
  }
  const cohort = readClosedHistoryCohort(
    required(values, "cohort"),
    required(values, "cohort-sha256"),
  );
  return { approval, cohort, kind: "cohort" };
}

function liveEvents(context: StoreServiceContext): readonly StoredEvent[] {
  const store = Store.readLayout(context, context.layout);
  try {
    return store?.events() ?? [];
  } finally {
    store?.close();
  }
}

/**
 * The policy active at the restore head, and its cohort: covered recipients and the minimum age
 * before the base head event, so every later qualification derives the same membership.
 */
function policyRun(context: StoreServiceContext, events: readonly StoredEvent[], id: string) {
  const policy = activeClosedHistoryPolicy(events, id);
  const target = closedHistoryPolicyScope(policy.scope);
  const roles =
    target.kind === "all"
      ? null
      : new Set(
          target.kind === "role"
            ? [target.role]
            : (context.layout.config.apps[target.app]?.roles ?? []),
        );
  const cohort = closedHistoryPolicyCohort(policy, roles, events.at(-1)!.at);
  return { binding: closedHistoryPolicyBinding(policy), cohort, policy };
}

function policySummary({ binding, policy }: ReturnType<typeof policyRun>) {
  const { approval, minAgeDays, scope, window } = policy;
  return { ...binding, approval, minAgeDays, scope, window };
}

function qualifyHistory(
  context: StoreServiceContext,
  source: Pick<FileCheckpointSource, "events" | "previous" | "tail">,
  registered: CompactionScope,
  anchor: CheckpointHead,
  mode: ClosedHistoryMode,
) {
  const { events } = source;
  const policy = mode.kind === "policy" ? policyRun(context, events, mode.id) : undefined;
  const auditedCohort =
    mode.kind === "cohort"
      ? verifyClosedHistoryCohort(mode.cohort, events, registered.registryRevision)
      : undefined;
  const legacyCompleteTokenMessageIds = new Set(
    [...(auditedCohort ?? [])].flatMap(([id, entry]) => (entry.legacyCompleteToken ? [id] : [])),
  );
  const legacyHandledDuplicates = new Map(
    [...(auditedCohort ?? [])].flatMap(([id, entry]) =>
      entry.legacyHandledDuplicate === undefined
        ? []
        : [[id, entry.legacyHandledDuplicate] as const],
    ),
  );
  const legacyArchiveMessageIds =
    mode.kind === "cohort" && mode.cohort.legacyArchive === true
      ? new Set(auditedCohort?.keys())
      : undefined;
  const scope = {
    ...registered,
    ...(policy === undefined ? {} : { messageWindow: policy.policy.window }),
    ...(mode.kind === "cohort" && mode.cohort.archiveWorkChain === true
      ? { messageWindow: 0 }
      : {}),
    ...(legacyCompleteTokenMessageIds.size === 0 ? {} : { legacyCompleteTokenMessageIds }),
    ...(legacyHandledDuplicates.size === 0 ? {} : { legacyHandledDuplicates }),
    ...(legacyArchiveMessageIds === undefined ? {} : { legacyArchiveMessageIds }),
  };
  const approved = auditedCohort ?? policy!.cohort;
  const plan = qualifyClosedHistory(source, scope, anchor, approved);
  return { approved, plan, policy, scope };
}

function previewClosedHistory(
  context: StoreServiceContext,
  mode: Extract<ClosedHistoryMode, { kind: "policy" }>,
) {
  const registered = registeredScope(context);
  const authority = compactionFileAuthority(context);
  const { assertCurrent, source } = readFileCheckpointPreview(authority.path);
  const { plan, policy } = qualifyHistory(
    context,
    source,
    registered,
    authority.receipt.head,
    mode,
  );
  assertCurrent();
  const current = compactionFileAuthority(context);
  if (
    current.path !== authority.path ||
    canonicalJson(current.receipt) !== canonicalJson(authority.receipt)
  ) {
    throw new ReasonedStoreError("compaction-custody-changed", "authority");
  }
  if (registry(context).revision !== registered.registryRevision) {
    throw new StoreError("compaction-registry-changed");
  }
  return {
    ...plan,
    kind: "closed-history-compaction-preview",
    policy: policySummary(policy!),
    schema: 1,
    selectedCount: plan.selected.length,
  };
}

function reviewedClosedHistory(
  context: StoreServiceContext,
  restoredSource: FileCheckpointSource,
  registered: CompactionScope,
  cutover: ReturnType<typeof compactionFileAuthority>["receipt"],
  mode: ClosedHistoryMode,
) {
  const { approved, plan, policy, scope } = qualifyHistory(
    context,
    restoredSource,
    registered,
    cutover.head,
    mode,
  );
  const selectors = {
    head: plan.head,
    messageIds: new Set(plan.selected),
    registryRevision: plan.registryRevision,
    routineEventSequences: new Set<number>(),
  };
  const cohort = { count: plan.selected.length, sha256: sha256(canonicalJson(plan.selected)) };
  const recipe = {
    baseHead: plan.head,
    cutoverId: cutover.id,
    registryRevision: plan.registryRevision,
    selected: plan.selected,
  };
  const incompleteArchive =
    mode.kind === "cohort" && mode.cohort.legacyArchive === true && plan.excluded.length > 0;
  const proof =
    plan.selected.length === 0 || incompleteArchive
      ? null
      : mode.kind === "cohort"
        ? {
            ...recipe,
            approval: mode.approval,
            cohortSha256: mode.cohort.sha256,
            ...(mode.cohort.legacyArchive === true ? { legacyArchive: true } : {}),
            kind: "closed-history" as const,
            schema: 3 as const,
          }
        : {
            ...recipe,
            cohort,
            kind: "closed-history-policy" as const,
            policy: policy!.binding,
            schema: 1 as const,
          };
  return { approved, cohort, plan, policy, proof, scope, selectors };
}

export function closedHistoryPlan(context: StoreServiceContext, values: Values) {
  const mode = closedHistoryMode(values);
  if (mode === undefined) {
    throw new Usage();
  }
  if (values.preview === true && mode.kind === "policy") {
    return previewClosedHistory(context, mode);
  }
  const { cutover, restoredSource } = restoreSource(context, values);
  const { cohort, plan, policy, proof, scope, selectors } = reviewedClosedHistory(
    context,
    restoredSource,
    registeredScope(context),
    cutover,
    mode,
  );
  if (policy !== undefined) {
    boundClosedHistoryPolicy(liveEvents(context), policy.binding);
  }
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
      scope.legacyArchiveMessageIds,
    );
  }
  if (registry(context).revision !== scope.registryRevision) {
    throw new StoreError("compaction-registry-changed");
  }
  return {
    ...plan,
    ...(mode.kind === "cohort"
      ? { cohortSha256: mode.cohort.sha256 }
      : { cohort, policy: policySummary(policy!) }),
    evidence: proof,
    kind: "closed-history-compaction-plan",
    replay,
    schema: 1,
  };
}

/**
 * Qualify the approved closed-history selection at a source's head: a bound policy must still be
 * active there, every selected original must still pass the planner over the full history, and
 * replay must stay state equivalent.
 */
function closedHistoryQualifier(
  readScope: () => CompactionScope,
  anchor: CheckpointHead,
  approved: ClosedHistoryCohortRule,
  selected: readonly string[],
  policy?: ReturnType<typeof policyRun>,
  archiveCohort?: ClosedHistoryCohort,
): FileCheckpointQualifier {
  const candidate = fileCheckpointQualifier(readScope, anchor);
  return (source) => {
    if (policy !== undefined) {
      boundClosedHistoryPolicy(source.events, policy.binding);
    }
    const scope = readScope();
    const currentApproval =
      archiveCohort === undefined
        ? approved
        : verifyClosedHistoryCohort(archiveCohort, source.events, scope.registryRevision);
    const qualified = new Set(
      qualifyClosedHistory(source, scope, anchor, currentApproval).selected,
    );
    if (selected.some((id) => !qualified.has(id))) {
      throw new StoreError("checkpoint-selection-unqualified");
    }
    const built = candidate(source);
    verifyClosedHistoryReplay(
      source,
      built.checkpoint,
      built.receipt,
      selected,
      scope.legacyArchiveMessageIds,
    );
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
  const mode = closedHistoryMode(values);
  const { cutover, excluded, path, restored, restoredSource } = restoreSource(context, values);
  externalPath(canonicalPath(file, dirname(file)), ...excluded, restored);
  let initial: ReturnType<typeof evidence>;
  let review: ReturnType<typeof reviewedClosedHistory> | undefined;
  if (mode === undefined) {
    initial = evidence(proofPath, restoredSource.events);
  } else {
    externalPath(canonicalPath(proofPath), ...excluded, restored);
    const supplied = regularJson(proofPath);
    review = reviewedClosedHistory(
      context,
      restoredSource,
      registeredScope(context),
      cutover,
      mode,
    );
    if (review.proof === null || canonicalJson(supplied) !== canonicalJson(review.proof)) {
      throw new StoreError("closed-history-evidence-mismatch");
    }
    initial = { digest: sha256(canonicalJson(supplied)), selectors: review.selectors };
  }
  const policy = review?.policy;
  const legacyCompleteTokenMessageIds = review?.scope.legacyCompleteTokenMessageIds;
  const legacyHandledDuplicates = review?.scope.legacyHandledDuplicates;
  const legacyArchiveMessageIds = review?.scope.legacyArchiveMessageIds;
  const messageWindow = review?.scope.messageWindow;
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
      ...(messageWindow === undefined ? {} : { messageWindow }),
      ...(legacyCompleteTokenMessageIds === undefined ? {} : { legacyCompleteTokenMessageIds }),
      ...(legacyHandledDuplicates === undefined ? {} : { legacyHandledDuplicates }),
      ...(legacyArchiveMessageIds === undefined ? {} : { legacyArchiveMessageIds }),
    };
  }
  const qualify =
    review === undefined
      ? fileCheckpointQualifier(scope, cutover.head)
      : closedHistoryQualifier(
          scope,
          cutover.head,
          review.approved,
          review.plan.selected,
          review.policy,
          mode?.kind === "cohort" && mode.cohort.legacyArchive === true ? mode.cohort : undefined,
        );
  return {
    baseHead,
    cohort: review?.cohort,
    cutover,
    file,
    initial,
    legacyArchive: mode?.kind === "cohort" && mode.cohort.legacyArchive === true,
    path,
    policy,
    qualify,
    restored,
    scope,
    selectionDigest: selectionDigest(restoredSource.events, initial.selectors),
  };
}

function receiptMetadata(
  {
    baseHead,
    cohort,
    cutover,
    initial,
    legacyArchive,
    policy,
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
    ...(legacyArchive ? { legacyArchive: true } : {}),
    ...(policy === undefined ? {} : { cohort: cohort!, policy: policy.binding }),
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
      if (input.policy !== undefined) {
        boundClosedHistoryPolicy(liveEvents(context), input.policy.binding);
      }
      const prepared = prepareFileCheckpoint(input.path, input.restored, input.qualify);
      input.scope();
      const record = receiptMetadata(input, prepared.id, prepared.restoreDigest);
      writeReceipt(input.file, record);
      return record;
    }),
);

/** A standing policy replaces the per-run activation approval and cites its own. */
function activationApproval(values: Values): string | undefined {
  if (text(values, "policy") !== undefined) {
    if (values.approval !== undefined) {
      throw new Usage();
    }
    return undefined;
  }
  return required(values, "approval");
}

export const compactionActivate: Handler = storeVerb(
  "store compaction-activate",
  COMPACTION_ACTIVATE_OPTIONS,
  (context, values) => {
    const id = required(values, "id");
    const approval = activationApproval(values);
    if (!isCanonicalUuid(id) || (approval !== undefined && !reference(approval, REF))) {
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
      return {
        ...record,
        approval: approval ?? input.policy!.policy.approval,
        checkpoint: { digest, head },
      };
    });
  },
);

export const compactionArchiveRead: Handler = storeVerb(
  "store compaction-archive-read",
  COMPACTION_ARCHIVE_READ_OPTIONS,
  (context, values) => {
    const { revision } = maintainer(context, values);
    const authority = compactionFileAuthority(context);
    const excluded = [context.layout.root, storeRoot(context.layout)];
    const receiptPath = externalPath(canonicalPath(required(values, "receipt")), ...excluded);
    const id = required(values, "id");
    const value = regularJson(receiptPath);
    if (
      !isCanonicalUuid(id) ||
      !isRecord(value) ||
      value.schema !== 2 ||
      value.legacyArchive !== true ||
      value.cutoverId !== authority.receipt.id ||
      !isCanonicalUuid(value.id) ||
      !reference(value.restoreDigest, HEX) ||
      !positive(value.registryRevision) ||
      !isRecord(value.baseHead) ||
      !positive(value.baseHead.seq) ||
      !reference(value.baseHead.hash, HEX) ||
      !isRecord(value.checkpoint) ||
      !isRecord(value.checkpoint.head) ||
      !positive(value.checkpoint.head.seq) ||
      !reference(value.checkpoint.head.hash, HEX) ||
      !reference(value.checkpoint.digest, HEX) ||
      typeof value.restored !== "string"
    ) {
      throw new StoreError("compaction-archive-receipt-invalid");
    }
    const restored = externalPath(canonicalPath(value.restored), ...excluded);
    externalPath(receiptPath, restored);
    const result = readLegacyArchivedBody(
      authority.path,
      {
        baseHead: { hash: value.baseHead.hash, seq: value.baseHead.seq },
        checkpoint: {
          digest: value.checkpoint.digest,
          head: { hash: value.checkpoint.head.hash, seq: value.checkpoint.head.seq },
        },
        id: value.id,
        registryRevision: value.registryRevision,
        restoreDigest: value.restoreDigest,
        restored,
      },
      id,
    );
    if (maintainer(context, values).revision !== revision) {
      throw new StoreError("compaction-registry-changed");
    }
    return result;
  },
);
