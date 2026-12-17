import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { writeDurable } from "../../../core/files/durable.ts";
import { holdLock } from "../../../core/files/lock.ts";
import { canonicalJson } from "../../eventCodec.ts";
import { ReasonedStoreError, StoreError } from "../../types.ts";
import {
  cancelFileJournalReservation,
  fenceFileJournal,
  type FileJournalReservation,
  fileJournalSourceSnapshot,
  type JournalBaseline,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournalHead,
} from "../journal.ts";
import {
  type CheckpointHead,
  type CheckpointSelection,
  type CompactionCheckpoint,
  isGenerationResetCheckpoint,
  prepareCompactionCheckpoint,
  verifyCompactionCheckpoint,
} from "./checkpoint.ts";
import {
  ACTIVE,
  activeSelection,
  archivedDigests,
  assertCurrentJournal,
  digest,
  type FileCheckpointQualifier,
  type FileCheckpointSource,
  generation,
  journalFor,
  metadata,
  predecessor,
  readCommittedFileCheckpoint,
  readFileCheckpointPreview,
  readFileCheckpointSource,
  readRegular,
  retirementGenerations,
  sameHead,
  sameSelection,
  selector,
  sourceHead,
  tailPath,
} from "./generationSource.ts";
import type { CompactionScope } from "./plan.ts";
import {
  assertHistoryRetirementFiles,
  assertHistoryRetirementManifest,
  type FileHistoryRetirementManifest,
  historyRetirementManifest,
  unlinkHistoryRetirementFiles,
} from "./retirement.ts";

function separateRestore(root: string, restored: string): FileCheckpointSource {
  if (
    !isAbsolute(root) ||
    resolve(root) !== root ||
    realpathSync(root) !== root ||
    !isAbsolute(restored) ||
    resolve(restored) !== restored ||
    realpathSync(restored) !== restored
  ) {
    throw new StoreError("checkpoint-restore-path-invalid");
  }
  for (const path of [relative(root, restored), relative(restored, root)]) {
    if (path === "" || !(path === ".." || path.startsWith("../"))) {
      throw new StoreError("checkpoint-restore-path-invalid");
    }
  }
  return readFileCheckpointSource(restored);
}

function sourceDigest({ archives, previous, tail }: Omit<FileCheckpointSource, "events">): string {
  return digest(previous === undefined ? tail : { archives, previous: previous.selection, tail });
}

export function fileCheckpointCandidate(
  { previous, tail }: FileCheckpointSource,
  scope: CompactionScope,
  anchor: CheckpointHead,
) {
  return prepareCompactionCheckpoint(tail.events, scope, anchor, previous);
}

export function fileCheckpointQualifier(
  readScope: () => CompactionScope,
  anchor: CheckpointHead,
): FileCheckpointQualifier {
  return (source) => {
    const scope = readScope();
    const evidence = scope.verifiedEvidence;
    const bound = evidence === undefined ? undefined : source.events[evidence.head.seq - 1];
    if (
      evidence === undefined ||
      bound?.seq !== evidence.head.seq ||
      bound.hash !== evidence.head.hash
    ) {
      throw new StoreError("checkpoint-evidence-mismatch");
    }
    const verifiedEvidence = { ...evidence, head: sourceHead(source) };
    return fileCheckpointCandidate(source, { ...scope, verifiedEvidence }, anchor);
  };
}

/** The receipt binding of a prepared selection. Activation builds the checkpoint at the live head. */
export interface PreparedFileCheckpoint {
  readonly baseHead: CheckpointHead;
  readonly id: string;
  readonly registryRevision: number;
  readonly restoreDigest: string;
}

/** The exact pre-boundary restore and its separately reviewable physical retirement inventory. */
export interface PreparedFileHistoryReset extends PreparedFileCheckpoint {
  readonly checkpointDigest: string;
  readonly retirement: FileHistoryRetirementManifest;
}

function retirementFromRestore(
  restored: string,
  source: FileCheckpointSource,
  reset: CompactionCheckpoint,
): FileHistoryRetirementManifest {
  return historyRetirementManifest(restored, reset, retirementGenerations(restored, source));
}

/** Read an independent restore and verify the complete commitment of a prepared receipt. */
export function readVerifiedFileCheckpointRestore(
  root: string,
  restored: string,
  { baseHead, restoreDigest }: Pick<PreparedFileCheckpoint, "baseHead" | "restoreDigest">,
): FileCheckpointSource {
  const source = separateRestore(root, restored);
  if (sourceDigest(source) !== restoreDigest || !sameHead(sourceHead(source), baseHead)) {
    throw new StoreError("checkpoint-restore-mismatch");
  }
  return source;
}

/** The live journal through the restore head must hold the restore's exact events and records. */
function assertRestorePrefix(
  restoreDigest: string,
  head: CheckpointHead,
  { archives, previous }: Pick<FileCheckpointSource, "archives" | "previous">,
  { baseline, path }: ReturnType<typeof journalFor>,
): void {
  const tail = fileJournalSourceSnapshot(path, baseline, head.seq);
  if (
    !sameHead(sourceHead({ previous, tail }), head) ||
    sourceDigest({ archives, previous, tail }) !== restoreDigest
  ) {
    throw new StoreError("checkpoint-restore-mismatch");
  }
}

/**
 * Qualify a selection on a separate restore at its base head and check that the live journal
 * extends that restore. Preparation takes no reservation and writes nothing.
 */
export function prepareFileCheckpoint(
  root: string,
  restored: string,
  qualify: FileCheckpointQualifier,
): PreparedFileCheckpoint {
  return prepareCheckpoint(root, restored, qualify, false).prepared;
}

function prepareCheckpoint(
  root: string,
  restored: string,
  qualify: FileCheckpointQualifier,
  reset: boolean,
) {
  const restoredSource = separateRestore(root, restored);
  const restoreDigest = sourceDigest(restoredSource);
  const previous = generation(root, activeSelection(root));
  if (!sameSelection(previous?.selection, restoredSource.previous?.selection)) {
    throw new StoreError("checkpoint-restore-mismatch");
  }
  const journal = journalFor(root, previous);
  assertCurrentJournal(journal.path);
  const baseHead = sourceHead(restoredSource);
  const archives = archivedDigests(root, previous);
  if (reset) {
    const tail = fileJournalSourceSnapshot(journal.path, journal.baseline);
    if (
      !sameHead(sourceHead({ previous, tail }), baseHead) ||
      sourceDigest({ archives, previous, tail }) !== restoreDigest ||
      !sameSelection(previous?.selection, activeSelection(root))
    ) {
      throw new StoreError("checkpoint-source-head-changed");
    }
    assertCurrentJournal(journal.path);
  } else {
    assertRestorePrefix(restoreDigest, baseHead, { archives, previous }, journal);
  }
  const { checkpoint, receipt } = qualify(restoredSource);
  if (isGenerationResetCheckpoint(checkpoint) !== reset) {
    throw new StoreError("history-reset-candidate-mismatch");
  }
  return {
    checkpoint,
    prepared: {
      baseHead,
      id: randomUUID(),
      registryRevision: checkpoint.registryRevision,
      restoreDigest,
    },
    receipt,
    restoredSource,
  };
}

/** Prepare a reset only while the selected live source exactly matches the independent restore. */
export function prepareFileHistoryReset(
  root: string,
  restored: string,
  qualify: FileCheckpointQualifier,
): PreparedFileHistoryReset {
  const { checkpoint, prepared, receipt, restoredSource } = prepareCheckpoint(
    root,
    restored,
    qualify,
    true,
  );
  const retirement = retirementFromRestore(restored, restoredSource, checkpoint);
  assertHistoryRetirementFiles(root, retirement);
  return { ...prepared, checkpointDigest: receipt.digest, retirement };
}

/** Activation leaves no reservation behind when it refuses before the fence. */
export function releaseAfterRefusal(
  path: string,
  reservation: FileJournalReservation,
  baseline?: JournalBaseline,
): void {
  try {
    cancelFileJournalReservation(path, reservation, baseline);
  } catch {
    // The original refusal is reported. A reservation that remains is visible to writers as
    // `compaction-reserved` and is released by an exact cancel or activation retry.
  }
}

/** A later write that protects a selected original changes the approved selection. */
function requalify(qualify: FileCheckpointQualifier, source: FileCheckpointSource) {
  try {
    return qualify(source);
  } catch (error) {
    if (error instanceof StoreError && error.code === "checkpoint-selection-unqualified") {
      throw new StoreError("compaction-selection-changed");
    }
    throw error;
  }
}

/**
 * Reserve the live head, qualify the approved selection again over the full live history, then
 * fence the source and select the checkpoint at that head. Events after the base head stay
 * unreduced, so the restore holds every removed body. The reservation lasts only for this call.
 */
export function selectFileCheckpoint(
  root: string,
  restored: string,
  prepared: PreparedFileCheckpoint,
  qualify: FileCheckpointQualifier,
  assertCurrent?: () => void,
): CheckpointSelection {
  return selectCheckpoint(root, restored, prepared, qualify, undefined, assertCurrent);
}

/** Select the exact approved reset. A later journal append requires a new restore and receipt. */
export function selectFileHistoryReset(
  root: string,
  restored: string,
  prepared: PreparedFileHistoryReset,
  qualify: FileCheckpointQualifier,
): CheckpointSelection {
  return selectCheckpoint(root, restored, prepared, qualify, prepared);
}

function selectCheckpoint(
  root: string,
  restored: string,
  prepared: PreparedFileCheckpoint,
  qualify: FileCheckpointQualifier,
  reset?: PreparedFileHistoryReset,
  assertCurrent?: () => void,
): CheckpointSelection {
  const { baseHead, id, registryRevision, restoreDigest } = prepared;
  const retirement = reset?.retirement;
  const directory = metadata(root);
  const activePath = join(directory, ACTIVE);
  const checkpointPath = join(directory, `checkpoint-${id}.json`);
  const restoredSource = readVerifiedFileCheckpointRestore(root, restored, prepared);
  const previousSelection = restoredSource.previous?.selection;
  let target: CheckpointSelection | undefined;
  function mustBeSourceOrSelected() {
    const active = activeSelection(root);
    const selected = target === undefined ? active?.id === id : sameSelection(active, target);
    if (!sameSelection(active, previousSelection) && !selected) {
      throw new ReasonedStoreError("compaction-custody-changed", "selection");
    }
    return active;
  }
  const active = mustBeSourceOrSelected();
  const restoredCandidate = qualify(restoredSource);
  if (
    isGenerationResetCheckpoint(restoredCandidate.checkpoint) !== (reset !== undefined) ||
    (reset !== undefined && restoredCandidate.receipt.digest !== reset.checkpointDigest)
  ) {
    throw new StoreError("history-reset-candidate-mismatch");
  }
  if (retirement !== undefined) {
    assertHistoryRetirementManifest(
      retirement,
      retirementFromRestore(restored, restoredSource, restoredCandidate.checkpoint),
    );
    const selected = { ...restoredCandidate.receipt, id };
    if (
      sameSelection(active, selected) &&
      readFileJournalReservation(tailPath(root, previousSelection)) === undefined
    ) {
      readCommittedFileCheckpoint(root, selected);
      return selected;
    }
    assertHistoryRetirementFiles(root, retirement);
  }
  const previous = generation(root, previousSelection);
  const archives = archivedDigests(root, previous);
  const journal = journalFor(root, previous);
  const { baseline, path } = journal;
  // An interrupted activation that already fenced the source resumes without a new reservation.
  const fenced = readFileJournalFence(path) !== undefined;
  let reservation: FileJournalReservation | undefined;
  if (fenced) {
    reservation = readFileJournalReservation(path);
    if (reservation !== undefined && reservation.id !== id) {
      throw new ReasonedStoreError("compaction-custody-changed", "writer");
    }
  } else {
    reservation = reserveFileJournalHead(path, { id, registryRevision }, baseline);
  }
  try {
    const tail = fileJournalSourceSnapshot(path, baseline);
    const head = sourceHead({ previous, tail });
    if (
      (reservation !== undefined && !sameHead(reservation.head, head)) ||
      (retirement !== undefined && !sameHead(baseHead, head))
    ) {
      throw new StoreError("checkpoint-source-head-changed");
    }
    assertRestorePrefix(restoreDigest, baseHead, { archives, previous }, journal);
    const events = [
      ...(previous?.checkpoint.entries.map(({ event }) => event) ?? []),
      ...tail.events,
    ];
    const { checkpoint, receipt } = requalify(qualify, { archives, events, previous, tail });
    if (
      isGenerationResetCheckpoint(checkpoint) !== (retirement !== undefined) ||
      (retirement !== undefined && receipt.digest !== restoredCandidate.receipt.digest)
    ) {
      throw new StoreError("history-reset-candidate-mismatch");
    }
    if (
      checkpoint.entries.some(
        ({ event, reducedDigest }) => reducedDigest !== undefined && event.seq > baseHead.seq,
      )
    ) {
      throw new StoreError("checkpoint-selection-unqualified");
    }
    const selection = { ...receipt, id };
    target = selection;
    const tailDigest = digest(tail);
    fenceFileJournal(
      path,
      selector({ ...selection, schema: 2 }),
      (current) => {
        mustBeSourceOrSelected();
        if (digest(current) !== tailDigest) {
          throw new StoreError("checkpoint-source-head-changed");
        }
        const staged = readRegular(checkpointPath);
        if (staged === undefined) {
          writeDurable(checkpointPath, `${canonicalJson(checkpoint)}\n`);
        } else {
          verifyCompactionCheckpoint(staged, receipt);
        }
        assertCurrent?.();
      },
      () => {
        if (!sameSelection(mustBeSourceOrSelected(), selection)) {
          writeDurable(activePath, `${canonicalJson({ ...selection, schema: 2 })}\n`);
        }
      },
      reservation,
      baseline,
    );
    return selection;
  } catch (error) {
    if (!fenced && readFileJournalFence(path) === undefined) {
      releaseAfterRefusal(path, reservation!, baseline);
    }
    throw error;
  }
}

/** Recheck the selected reset and full independent restore before an operator approves deletion. */
export function verifyFileHistoryRetirement(
  root: string,
  restored: string,
  prepared: PreparedFileHistoryReset,
  selection: CheckpointSelection,
) {
  const restoredSource = readVerifiedFileCheckpointRestore(root, restored, prepared);
  const preview = readFileCheckpointPreview(root);
  const reset = preview.source.previous;
  if (
    reset === undefined ||
    !sameSelection(reset.selection, selection) ||
    selection.id !== prepared.id ||
    selection.digest !== prepared.checkpointDigest ||
    !sameHead(selection.head, prepared.baseHead) ||
    reset.checkpoint.registryRevision !== prepared.registryRevision ||
    !isGenerationResetCheckpoint(reset.checkpoint) ||
    !sameSelection(predecessor(reset.checkpoint), restoredSource.previous?.selection)
  ) {
    throw new StoreError("history-retirement-custody-changed");
  }
  const manifest = retirementFromRestore(restored, restoredSource, reset.checkpoint);
  assertHistoryRetirementManifest(prepared.retirement, manifest);
  assertHistoryRetirementFiles(root, manifest, selection);
  preview.assertCurrent();
  return { head: sourceHead(preview.source), manifestDigest: manifest.digest, selection };
}

/** Delete only the verified pre-reset allowlist, after explicit operator approval. */
export function retireFileHistoryPaths(
  root: string,
  restored: string,
  prepared: PreparedFileHistoryReset,
  approved: ReturnType<typeof verifyFileHistoryRetirement>,
) {
  const active = activeSelection(root);
  if (!sameSelection(active, approved.selection)) {
    throw new StoreError("history-retirement-custody-changed");
  }
  const reset = generation(root, active)?.checkpoint;
  if (reset === undefined || !isGenerationResetCheckpoint(reset)) {
    throw new StoreError("history-retirement-custody-changed");
  }
  const lockPath = join(tailPath(root, predecessor(reset)), "journal", "writer.lock");
  const lockFile = lstatSync(lockPath, { throwIfNoEntry: false });
  if (lockFile === undefined || !lockFile.isFile() || lockFile.nlink !== 1) {
    throw new StoreError("history-retirement-path-invalid");
  }
  const lock = holdLock(lockPath, { readOnly: true, timeoutSeconds: 5 });
  try {
    const current = verifyFileHistoryRetirement(root, restored, prepared, approved.selection);
    if (
      current.manifestDigest !== approved.manifestDigest ||
      !sameHead(current.head, approved.head)
    ) {
      throw new StoreError("history-retirement-custody-changed");
    }
    return unlinkHistoryRetirementFiles(root, prepared.retirement, current.selection);
  } finally {
    lock.release();
  }
}
