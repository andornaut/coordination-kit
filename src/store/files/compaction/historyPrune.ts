import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { fsyncDirectory, tempPrefix, writeDurable } from "../../../core/files/durable.ts";
import { holdLock } from "../../../core/files/lock.ts";
import { canonicalJson, REF } from "../../eventCodec.ts";
import { derivedId } from "../../messages/notices.ts";
import { ensure, ReasonedStoreError, StoreError } from "../../types.ts";
import {
  assertFileJournalFence,
  cancelFileJournalReservation,
  fenceFileJournal,
  fileJournalSourceSnapshot,
  openFileJournal,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournal,
} from "../journal.ts";
import {
  type CheckpointHead,
  type CheckpointSelection,
  isGenerationResetCheckpoint,
  verifyCompactionCheckpoint,
} from "./checkpoint.ts";
import { releaseAfterRefusal } from "./generation.ts";
import {
  ACTIVE,
  activeSelection,
  assertCurrentJournal,
  digest,
  type FileCheckpointQualifier,
  type FileCheckpointSource,
  generation,
  INITIAL_HEAD,
  journalFor,
  metadata,
  predecessor,
  readCommittedFileCheckpoint,
  readRegular,
  replaySource,
  retirementGenerations,
  sameHead,
  sameSelection,
  selector,
  sourceHead,
  tailPath,
} from "./generationSource.ts";
import {
  assertHistoryRetirementFiles,
  assertHistoryRetirementManifest,
  clearHistoryRetirementMarker,
  type FileHistoryRetirementManifest,
  historyRetirementManifest,
  type RetiredFenceRange,
  retirementAllocatedBytes,
  unlinkHistoryRetirementFiles,
} from "./retirement.ts";

const HEX = /^[a-f0-9]{64}$/;

type PruneReplayProof = {
  readonly activeSha256: string;
  readonly stateEquivalent: true;
  readonly inventory: {
    readonly messages: {
      readonly keep: { readonly count: number };
      readonly retire: { readonly count: number };
      readonly retireBodyBytes: number;
      readonly protectedWithoutBody: readonly string[];
    };
    readonly transport: { readonly retire: { readonly count: number } };
  };
};

export type FileHistoryPruneQualifier = (
  source: FileCheckpointSource,
) => ReturnType<FileCheckpointQualifier> & { readonly proof?: PruneReplayProof };

export interface FileHistoryPrunePlan {
  readonly baseHead: CheckpointHead;
  readonly checkpointBytes: number;
  readonly checkpointDigest: string;
  readonly custody: string;
  readonly digest: string;
  readonly proof?: {
    readonly activeSha256: string;
    readonly keptMessages: number;
    readonly protectedWithoutBody: number;
    readonly retiredBodyBytes: number;
    readonly retiredMessages: number;
    readonly retiredTransport: number;
    readonly stateEquivalent: true;
  };
  readonly registryRevision: number;
  readonly retirementDigest: string;
  readonly retirementFiles: number;
  readonly storage?: {
    readonly reclaimableBytes: number;
    readonly retainedBytes: number;
  };
  readonly selectionId: string;
  readonly sourceSelection: CheckpointSelection | null;
  readonly stagingBytes: number;
}

export interface FileHistoryPruneResult {
  readonly alreadyAbsent: number;
  readonly approval: string;
  readonly plan: FileHistoryPrunePlan;
  readonly removed: number;
  readonly selection: CheckpointSelection;
}

interface PruneIntent {
  readonly approval: string;
  readonly plan: FileHistoryPrunePlan;
  readonly retirement: FileHistoryRetirementManifest;
}

const PRUNE_INTENT = "history-prune-intent.json";
// Bound rounded allocations for intent, checkpoint, fence, selector, reservation and receipt.
const PRUNE_METADATA_BYTES = 1024 * 1024;

function pruneSelection(plan: FileHistoryPrunePlan): CheckpointSelection {
  return { digest: plan.checkpointDigest, head: plan.baseHead, id: plan.selectionId };
}

function pruneReceiptPath(directory: string, planDigest: string): string {
  return join(directory, `history-prune-receipt-${planDigest}.json`);
}

function validPrunePlan(value: unknown): value is FileHistoryPrunePlan {
  if (!isRecord(value)) {
    return false;
  }
  const { digest: expected, ...bound } = value;
  return typeof expected === "string" && HEX.test(expected) && digest(bound) === expected;
}

function parsePruneIntent(value: unknown): PruneIntent | undefined {
  if (value === undefined) {
    return undefined;
  }
  ensure(
    isRecord(value) &&
      typeof value.approval === "string" &&
      REF.test(value.approval) &&
      validPrunePlan(value.plan) &&
      isRecord(value.retirement) &&
      Array.isArray(value.retirement.files) &&
      value.retirement.files.length === value.plan.retirementFiles &&
      value.retirement.digest === value.plan.retirementDigest &&
      digest(value.retirement.files) === value.plan.retirementDigest,
    "history-prune-intent-invalid",
  );
  return value as unknown as PruneIntent;
}

function readPruneReceipt(
  directory: string,
  planDigest: string,
): FileHistoryPruneResult | undefined {
  const value = readRegular(pruneReceiptPath(directory, planDigest));
  if (value === undefined) {
    return undefined;
  }
  ensure(
    isRecord(value) &&
      typeof value.approval === "string" &&
      REF.test(value.approval) &&
      validPrunePlan(value.plan) &&
      value.plan.digest === planDigest &&
      typeof value.alreadyAbsent === "number" &&
      Number.isSafeInteger(value.alreadyAbsent) &&
      value.alreadyAbsent >= 0 &&
      typeof value.removed === "number" &&
      Number.isSafeInteger(value.removed) &&
      value.removed >= 0 &&
      value.alreadyAbsent + value.removed === value.plan.retirementFiles &&
      canonicalJson(value.selection) === canonicalJson(pruneSelection(value.plan)),
    "history-prune-receipt-invalid",
  );
  return value as unknown as FileHistoryPruneResult;
}

/** Recover exact old tail ranges using only the fence files retained by selection and pruning. */
function retiredFenceRanges(
  root: string,
  source: Pick<FileCheckpointSource, "events" | "previous">,
): RetiredFenceRange[] {
  const boundary = source.previous?.checkpoint.generationReset;
  const selected = source.previous?.selection;
  if (boundary === undefined || selected === undefined) {
    return [];
  }
  const ranges: RetiredFenceRange[] = [];
  const visited = new Set<string>();
  let prior: CheckpointSelection | undefined;
  while (!sameSelection(prior, selected)) {
    const path = tailPath(root, prior);
    const bytes = readFileJournalFence(path);
    ensure(bytes !== undefined, "history-prune-fence-chain-invalid");
    const fence = selector(JSON.parse(bytes.toString("utf8")) as unknown);
    const event = source.events[fence.head.seq - 1];
    const after = prior?.head.seq ?? 0;
    ensure(
      !visited.has(fence.id) &&
        fence.head.seq >= after &&
        fence.head.seq <= selected.head.seq &&
        event !== undefined &&
        sameHead(event, fence.head),
      "history-prune-fence-chain-invalid",
    );
    assertFileJournalFence(path, fence);
    const through = Math.min(boundary.seq, fence.head.seq);
    if (through > after) {
      ranges.push({ after, prefix: relative(root, path), through });
    }
    visited.add(fence.id);
    prior = fence;
  }
  return ranges;
}

interface FileHistoryPrunePolicy {
  readonly retireProjections?: boolean;
  readonly measureStorage?: boolean;
}

function pruneCandidate(
  root: string,
  qualify: FileHistoryPruneQualifier,
  custody: string,
  policy: FileHistoryPrunePolicy,
  expected?: FileHistoryPrunePlan,
) {
  ensure(HEX.test(custody), "history-prune-custody-invalid");
  const selected = activeSelection(root);
  if (expected !== undefined) {
    ensure(
      sameSelection(selected, expected.sourceSelection ?? undefined),
      "checkpoint-source-head-changed",
    );
  }
  const previous = generation(root, selected);
  const journal = journalFor(root, previous);
  const fenced = readFileJournalFence(journal.path) !== undefined;
  if (fenced && expected !== undefined) {
    assertFileJournalFence(journal.path, pruneSelection(expected));
  } else {
    assertCurrentJournal(journal.path);
  }
  const tail = fileJournalSourceSnapshot(journal.path, journal.baseline);
  const source = replaySource(previous, tail);
  const baseHead = sourceHead(source);
  if (expected !== undefined) {
    ensure(sameHead(baseHead, expected.baseHead), "checkpoint-source-head-changed");
  }
  const generations = retirementGenerations(root, source);
  const { checkpoint, proof, receipt } = qualify({
    ...source,
    archives: generations.slice(1).map(({ snapshot }) => digest(snapshot)),
  });
  ensure(
    isGenerationResetCheckpoint(checkpoint) &&
      sameHead(receipt.head, baseHead) &&
      sameSelection(predecessor(checkpoint), selected),
    "history-reset-candidate-mismatch",
  );
  verifyCompactionCheckpoint(checkpoint, receipt);
  const retirement = historyRetirementManifest(root, checkpoint, generations, {
    events: source.events,
    ...(fenced ? {} : { liveTailPrefix: relative(root, journal.path) }),
    ranges: retiredFenceRanges(root, source),
    ...(policy.retireProjections === true ? { retireProjections: true } : {}),
  });
  const checkpointBytes = Buffer.byteLength(canonicalJson(checkpoint)) + 1;
  const summary = {
    baseHead,
    checkpointBytes,
    checkpointDigest: receipt.digest,
    custody,
    ...(proof === undefined
      ? {}
      : {
          proof: {
            activeSha256: proof.activeSha256,
            keptMessages: proof.inventory.messages.keep.count,
            protectedWithoutBody: proof.inventory.messages.protectedWithoutBody.length,
            retiredBodyBytes: proof.inventory.messages.retireBodyBytes,
            retiredMessages: proof.inventory.messages.retire.count,
            retiredTransport: proof.inventory.transport.retire.count,
            stateEquivalent: proof.stateEquivalent,
          },
        }),
    registryRevision: checkpoint.registryRevision,
    retirementDigest: retirement.digest,
    retirementFiles: retirement.files.length,
    selectionId: derivedId("history-prune", receipt.digest, retirement.digest, custody),
    sourceSelection: selected ?? null,
    ...(policy.measureStorage === true
      ? {
          storage: {
            reclaimableBytes: retirementAllocatedBytes(root, retirement),
            retainedBytes: checkpointBytes + PRUNE_METADATA_BYTES,
          },
        }
      : {}),
    stagingBytes:
      checkpointBytes + Buffer.byteLength(canonicalJson(retirement)) + PRUNE_METADATA_BYTES,
  };
  const plan = { ...summary, digest: digest(summary) };
  ensure(sameSelection(activeSelection(root), selected), "checkpoint-source-head-changed");
  if (!fenced) {
    assertCurrentJournal(journal.path);
    const cursor = Math.max(baseHead.seq - 1, 0);
    const head =
      openFileJournal(journal.path, journal.baseline).events(cursor).at(-1) ??
      previous?.checkpoint.head ??
      INITIAL_HEAD;
    ensure(sameHead(head, baseHead), "checkpoint-source-head-changed");
    assertCurrentJournal(journal.path);
  }
  return { checkpoint, journal, plan, retirement, tailDigest: digest(tail) };
}

/** Read the exact filesystem plan, or the existing durable intent for an interrupted run. */
export function planFileHistoryPrune(
  root: string,
  qualify: FileHistoryPruneQualifier,
  custody: string,
  policy: FileHistoryPrunePolicy = {},
): FileHistoryPrunePlan {
  const directory = metadata(root);
  const intent = parsePruneIntent(readRegular(join(directory, PRUNE_INTENT)));
  if (intent !== undefined && readPruneReceipt(directory, intent.plan.digest) === undefined) {
    return intent.plan;
  }
  return pruneCandidate(root, qualify, custody, policy).plan;
}

function discardPruneIntent(directory: string): void {
  unlinkSync(join(directory, PRUNE_INTENT));
  fsyncDirectory(directory);
}

/** The metadata lease serializes all writers of these exact durable-write targets. */
function removePruneTemps(directory: string, filename: string): void {
  const prefix = tempPrefix(filename);
  let changed = false;
  for (const name of readdirSync(directory)) {
    if (name.startsWith(prefix) && /^\d+\.[a-f0-9]{12}\.tmp$/.test(name.slice(prefix.length))) {
      const path = join(directory, name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      ensure(info?.isFile() && info.nlink === 1, "history-prune-intent-invalid");
      unlinkSync(path);
      changed = true;
    }
  }
  if (changed) {
    fsyncDirectory(directory);
  }
}

function abandonUnfencedPrune(root: string, directory: string, intent: PruneIntent): void {
  const { plan } = intent;
  const sourceSelection = plan.sourceSelection ?? undefined;
  const path = tailPath(root, sourceSelection);
  if (readFileJournalFence(path) !== undefined || activeSelection(root)?.id === plan.selectionId) {
    return;
  }
  const reservation = readFileJournalReservation(path);
  if (reservation !== undefined && reservation.id !== plan.selectionId) {
    return;
  }
  if (reservation !== undefined) {
    ensure(
      reservation.registryRevision === plan.registryRevision &&
        sameHead(reservation.head, plan.baseHead),
      "history-prune-reservation-pending",
    );
  }
  const name = `checkpoint-${plan.selectionId}.json`;
  const checkpointPath = join(directory, name);
  const staged = readRegular(checkpointPath);
  if (staged !== undefined) {
    verifyCompactionCheckpoint(staged, pruneSelection(plan));
    unlinkSync(checkpointPath);
    fsyncDirectory(directory);
  }
  removePruneTemps(directory, name);
  if (reservation !== undefined) {
    const { baseline } = journalFor(root, generation(root, sourceSelection));
    cancelFileJournalReservation(path, reservation, baseline);
  }
  discardPruneIntent(directory);
}

interface FileHistoryPruneOptions extends FileHistoryPrunePolicy {
  readonly approval: string;
  readonly assertCustody?: () => void;
  readonly checkBudget: (additionalBytes: number) => void;
  readonly custody: string;
  readonly planDigest: string;
}

function selectPruneCandidate(
  root: string,
  directory: string,
  intent: PruneIntent,
  candidate: ReturnType<typeof pruneCandidate>,
  options: FileHistoryPruneOptions,
) {
  const { plan, retirement } = intent;
  const { baseline, path } = candidate.journal;
  const selection = pruneSelection(plan);
  const checkpointName = `checkpoint-${selection.id}.json`;
  const checkpointPath = join(directory, checkpointName);
  assertHistoryRetirementManifest(retirement, candidate.retirement);
  ensure(candidate.plan.digest === plan.digest, "history-prune-plan-changed");
  options.assertCustody?.();
  removePruneTemps(directory, checkpointName);
  const fenced = readFileJournalFence(path) !== undefined;
  const reservation = fenced
    ? readFileJournalReservation(path)
    : reserveFileJournal(
        path,
        { head: plan.baseHead, id: selection.id, registryRevision: plan.registryRevision },
        baseline,
      );
  if (reservation !== undefined && reservation.id !== selection.id) {
    throw new ReasonedStoreError("compaction-custody-changed", "writer");
  }
  try {
    fenceFileJournal(
      path,
      selection,
      (current) => {
        ensure(
          sameSelection(activeSelection(root), plan.sourceSelection ?? undefined) &&
            digest(current) === candidate.tailDigest,
          "checkpoint-source-head-changed",
        );
        options.assertCustody?.();
        removePruneTemps(path, "compaction-reservation.json");
        removePruneTemps(join(path, "journal"), "checkpoint-fence.json");
        const staged = readRegular(checkpointPath);
        if (staged === undefined) {
          options.checkBudget(plan.checkpointBytes + PRUNE_METADATA_BYTES);
          writeDurable(checkpointPath, `${canonicalJson(candidate.checkpoint)}\n`);
        } else {
          verifyCompactionCheckpoint(staged, selection);
        }
      },
      () => {
        options.assertCustody?.();
        removePruneTemps(directory, ACTIVE);
        writeDurable(join(directory, ACTIVE), `${canonicalJson({ ...selection, schema: 2 })}\n`);
      },
      reservation,
      baseline,
    );
  } catch (error) {
    if (!fenced && reservation !== undefined && readFileJournalFence(path) === undefined) {
      releaseAfterRefusal(path, reservation, baseline);
    }
    throw error;
  }
}

function finishPrune(root: string, directory: string, intent: PruneIntent): FileHistoryPruneResult {
  const { approval, plan, retirement } = intent;
  const selection = pruneSelection(plan);
  const sourceSelection = plan.sourceSelection ?? undefined;
  const old = tailPath(root, sourceSelection);
  const reservation = readFileJournalReservation(old);
  if (reservation !== undefined) {
    ensure(
      reservation.id === selection.id && reservation.registryRevision === plan.registryRevision,
      "history-prune-reservation-pending",
    );
    // A selector made durable just before interruption may still own its old reservation.
    readCommittedFileCheckpoint(root, selection);
    assertHistoryRetirementFiles(root, retirement);
    fenceFileJournal(
      old,
      selection,
      () => {},
      () => {},
      reservation,
      journalFor(root, generation(root, sourceSelection)).baseline,
    );
  }
  const lockPath = join(old, "journal", "writer.lock");
  const lockFile = lstatSync(lockPath, { throwIfNoEntry: false });
  ensure(lockFile?.isFile() && lockFile.nlink === 1, "history-retirement-path-invalid");
  const lock = holdLock(lockPath, { readOnly: true, timeoutSeconds: 5 });
  try {
    const selected = readCommittedFileCheckpoint(root, selection);
    ensure(
      isGenerationResetCheckpoint(selected) &&
        sameSelection(predecessor(selected), plan.sourceSelection ?? undefined),
      "history-retirement-custody-changed",
    );
    removePruneTemps(directory, `history-retirement-${selection.id}.json`);
    const counts = unlinkHistoryRetirementFiles(root, retirement, selection);
    const result = { ...counts, approval, plan, selection };
    writeDurable(pruneReceiptPath(directory, plan.digest), `${canonicalJson(result)}\n`);
    clearHistoryRetirementMarker(root, selection, retirement);
    discardPruneIntent(directory);
    return result;
  } finally {
    lock.release();
  }
}

/** Apply one exact plan in place, keeping only a compact receipt after physical retirement. */
export function applyFileHistoryPrune(
  root: string,
  qualify: FileHistoryPruneQualifier,
  options: FileHistoryPruneOptions,
): FileHistoryPruneResult {
  ensure(
    HEX.test(options.planDigest) && REF.test(options.approval),
    "history-prune-approval-invalid",
  );
  const directory = metadata(root);
  // Separate from all per-generation writer locks, and does not create a filesystem entry.
  const lease = holdLock(directory, { readOnly: true, timeoutSeconds: 5 });
  try {
    removePruneTemps(directory, PRUNE_INTENT);
    removePruneTemps(directory, `history-prune-receipt-${options.planDigest}.json`);
    const intentPath = join(directory, PRUNE_INTENT);
    let intent = parsePruneIntent(readRegular(intentPath));
    if (intent !== undefined && readPruneReceipt(directory, intent.plan.digest) !== undefined) {
      clearHistoryRetirementMarker(root, pruneSelection(intent.plan), intent.retirement);
      discardPruneIntent(directory);
      intent = undefined;
    }
    const completed = readPruneReceipt(directory, options.planDigest);
    if (completed !== undefined) {
      ensure(completed.approval === options.approval, "history-prune-approval-invalid");
      return completed;
    }
    if (intent === undefined) {
      options.assertCustody?.();
      const candidate = pruneCandidate(root, qualify, options.custody, options);
      ensure(candidate.plan.digest === options.planDigest, "history-prune-plan-changed");
      options.checkBudget(candidate.plan.stagingBytes);
      intent = {
        approval: options.approval,
        plan: candidate.plan,
        retirement: candidate.retirement,
      };
      writeDurable(intentPath, `${canonicalJson(intent)}\n`);
      selectPruneCandidate(root, directory, intent, candidate, options);
    } else {
      ensure(
        intent.plan.digest === options.planDigest && intent.approval === options.approval,
        "history-prune-approval-invalid",
      );
      const selection = pruneSelection(intent.plan);
      if (!sameSelection(activeSelection(root), selection)) {
        try {
          ensure(options.custody === intent.plan.custody, "history-prune-custody-changed");
          options.assertCustody?.();
          const candidate = pruneCandidate(root, qualify, options.custody, options, intent.plan);
          selectPruneCandidate(root, directory, intent, candidate, options);
        } catch (error) {
          if (
            error instanceof StoreError &&
            [
              "checkpoint-source-head-changed",
              "history-prune-custody-changed",
              "history-prune-plan-changed",
            ].includes(error.code)
          ) {
            abandonUnfencedPrune(root, directory, intent);
          }
          throw error;
        }
      }
    }
    return finishPrune(root, directory, intent);
  } finally {
    lease.release();
  }
}
