import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { fsyncDirectory, readJson, tempPrefix, writeDurable } from "../../../core/files/durable.ts";
import { holdLock } from "../../../core/files/lock.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { canonicalJson, REF, sha256 } from "../../eventCodec.ts";
import type { FileProjection } from "../../fileProjection.ts";
import { derivedId } from "../../messages/notices.ts";
import { ensure, GENESIS, ReasonedStoreError, StoreError } from "../../types.ts";
import {
  assertFileJournalFence,
  cancelFileJournalReservation,
  fenceFileJournal,
  type FileJournal,
  type FileJournalReservation,
  fileJournalSourceSnapshot,
  type JournalBaseline,
  openFileJournal,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournal,
  reserveFileJournalHead,
  retiredFileJournalSnapshot,
} from "../journal.ts";
import {
  type CheckpointHead,
  type CheckpointPredecessor,
  type CheckpointReceipt,
  type CheckpointSelection,
  type CompactionCheckpoint,
  isGenerationResetCheckpoint,
  prepareCompactionCheckpoint,
  verifyCompactionCheckpoint,
} from "./checkpoint.ts";
import type { CompactionScope } from "./plan.ts";
import {
  assertHistoryRetirementFiles,
  assertHistoryRetirementManifest,
  clearHistoryRetirementMarker,
  type FileHistoryRetirementManifest,
  historyRetirementManifest,
  type RetiredFenceRange,
  type RetiredGeneration,
  unlinkHistoryRetirementFiles,
} from "./retirement.ts";

const ACTIVE = "active-checkpoint.json";
const INITIAL_HEAD: CheckpointHead = { hash: GENESIS, seq: 0 };
const HEX = /^[a-f0-9]{64}$/;

type JournalSnapshot = ReturnType<FileJournal["snapshot"]>;

export interface FileCheckpointSource {
  readonly archives: readonly string[];
  readonly events: JournalSnapshot["events"];
  readonly previous: CheckpointPredecessor | undefined;
  readonly tail: JournalSnapshot;
}

function readRegular(path: string): unknown {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file === undefined) {
    return undefined;
  }
  if (!file.isFile() || file.nlink !== 1) {
    throw new StoreError("checkpoint-path-invalid");
  }
  return readJson(path);
}

function metadata(root: string): string {
  const directory = join(root, "journal");
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new StoreError("checkpoint-journal-unavailable");
  }
  return directory;
}

function selector(value: unknown): CheckpointSelection {
  if (
    !isRecord(value) ||
    value.schema !== 2 ||
    !isCanonicalUuid(value.id) ||
    typeof value.digest !== "string" ||
    !HEX.test(value.digest) ||
    !isRecord(value.head) ||
    typeof value.head.hash !== "string" ||
    !HEX.test(value.head.hash) ||
    typeof value.head.seq !== "number" ||
    !Number.isSafeInteger(value.head.seq) ||
    value.head.seq <= 0 ||
    Object.keys(value).sort().join(",") !== "digest,head,id,schema" ||
    Object.keys(value.head).sort().join(",") !== "hash,seq"
  ) {
    throw new StoreError("checkpoint-selector-invalid");
  }
  return {
    digest: value.digest,
    head: { hash: value.head.hash, seq: value.head.seq },
    id: value.id,
  };
}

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

function digest(value: unknown): string {
  return sha256(canonicalJson(value));
}

function sourceDigest({ archives, previous, tail }: Omit<FileCheckpointSource, "events">): string {
  return digest(previous === undefined ? tail : { archives, previous: previous.selection, tail });
}

function activeSelection(root: string): CheckpointSelection | undefined {
  const directory = join(root, "journal");
  const journal = lstatSync(directory, { throwIfNoEntry: false });
  if (journal === undefined) {
    return undefined;
  }
  if (!journal.isDirectory()) {
    throw new StoreError("checkpoint-path-invalid");
  }
  const value = readRegular(join(directory, ACTIVE));
  return value === undefined ? undefined : selector(value);
}

function tailPath(root: string, previous?: CheckpointSelection): string {
  return previous === undefined ? root : join(root, "journal", `tail-${previous.id}`);
}

function predecessor(checkpoint: CompactionCheckpoint): CheckpointSelection | undefined {
  const prior = checkpoint.predecessor;
  if (prior === undefined) {
    return undefined;
  }
  const qualified = selector({ ...prior, schema: 2 });
  if (
    qualified.head.seq > checkpoint.head.seq ||
    canonicalJson(qualified) !== canonicalJson(prior)
  ) {
    throw new StoreError("checkpoint-predecessor-invalid");
  }
  return qualified;
}

function generation(
  root: string,
  selection?: CheckpointSelection,
): CheckpointPredecessor | undefined {
  if (selection === undefined) {
    return undefined;
  }
  const value = readRegular(join(metadata(root), `checkpoint-${selection.id}.json`));
  const checkpoint = verifyCompactionCheckpoint(value, selection);
  const prior = predecessor(checkpoint);
  if (prior?.id === selection.id) {
    throw new StoreError("checkpoint-predecessor-invalid");
  }
  assertFileJournalFence(tailPath(root, prior), selection);
  return { checkpoint, selection };
}

function journalFor(
  root: string,
  previous?: CheckpointPredecessor,
): {
  readonly baseline: JournalBaseline | undefined;
  readonly path: string;
} {
  return {
    baseline:
      previous === undefined
        ? undefined
        : {
            head: previous.checkpoint.head,
            keys: new Set(previous.checkpoint.entries.map(({ event }) => event.key)),
          },
    path: tailPath(root, previous?.selection),
  };
}

export function fileCheckpointJournal(root: string) {
  return journalFor(root, generation(root, activeSelection(root)));
}

export function assertCurrentJournal(path: string): void {
  if (readFileJournalFence(path) !== undefined) {
    throw new StoreError("checkpoint-selection-pending");
  }
}

function readyJournal(path: string, baseline?: JournalBaseline): FileJournal {
  assertCurrentJournal(path);
  return openFileJournal(path, baseline);
}

function archivedDigests(root: string, previous?: CheckpointPredecessor): string[] {
  const ids = new Set<string>();
  const archives: string[] = [];
  let current = previous;
  while (current !== undefined) {
    const { checkpoint, selection } = current;
    if (isGenerationResetCheckpoint(checkpoint)) {
      break;
    }
    if (ids.has(selection.id)) {
      throw new StoreError("checkpoint-predecessor-invalid");
    }
    ids.add(selection.id);
    current = generation(root, predecessor(checkpoint));
    const { baseline, path } = journalFor(root, current);
    archives.push(digest(retiredFileJournalSnapshot(path, selection, baseline)));
  }
  return archives;
}

function replaySource(
  previous: CheckpointPredecessor | undefined,
  tail: JournalSnapshot,
): Pick<FileCheckpointSource, "events" | "previous" | "tail"> {
  const events =
    previous === undefined
      ? tail.events
      : [...previous.checkpoint.entries.map(({ event }) => event), ...tail.events];
  return { events, previous, tail };
}

/** Inspect committed chains and companion digests, including retired journals, for restore proof. */
export function readFileCheckpointSource(root: string): FileCheckpointSource {
  const previous = generation(root, activeSelection(root));
  const { baseline, path } = journalFor(root, previous);
  const source = replaySource(previous, readyJournal(path, baseline).snapshot());
  return { ...source, archives: archivedDigests(root, previous) };
}

/** Read an exact generation only if the active selector commits to it. */
export function readCommittedFileCheckpoint(
  root: string,
  expected: CheckpointSelection,
): CompactionCheckpoint {
  const active = activeSelection(root);
  const currentTail = tailPath(root, active);
  assertCurrentJournal(currentTail);
  const visited = new Set<string>();
  let selection = active;
  while (selection !== undefined && !visited.has(selection.id)) {
    visited.add(selection.id);
    const { checkpoint } = generation(root, selection)!;
    if (selection.id === expected.id) {
      if (!sameSelection(selection, expected)) {
        throw new StoreError("checkpoint-proof-mismatch");
      }
      if (!sameSelection(active, activeSelection(root))) {
        throw new StoreError("checkpoint-source-head-changed");
      }
      assertCurrentJournal(currentTail);
      return checkpoint;
    }
    if (isGenerationResetCheckpoint(checkpoint)) {
      break;
    }
    selection = predecessor(checkpoint);
  }
  throw new StoreError("checkpoint-generation-unavailable");
}

/** Read the selected checkpoint and active tail for a preview, without reading retired batches. */
export function readFileCheckpointPreview(root: string) {
  const selection = activeSelection(root);
  const previous = generation(root, selection);
  const { baseline, path } = journalFor(root, previous);
  const journal = openFileJournal(path, baseline);
  const priorPath =
    previous === undefined ? undefined : tailPath(root, predecessor(previous.checkpoint));

  const assertSelected = () => {
    if (!sameSelection(selection, activeSelection(root))) {
      throw new StoreError("checkpoint-source-head-changed");
    }
    if (selection !== undefined && priorPath !== undefined) {
      assertFileJournalFence(priorPath, selection);
    }
    assertCurrentJournal(path);
  };
  const readCurrent = <T>(read: () => T): T => {
    assertSelected();
    try {
      return read();
    } finally {
      assertSelected();
    }
  };
  const source = replaySource(
    previous,
    readCurrent(() => journal.snapshot()),
  );
  const head = sourceHead(source);
  return {
    assertCurrent: () => {
      // Include the expected head so a same-sequence replacement fails as well as an append.
      const cursor = Math.max(head.seq - 1, 0);
      const current = readCurrent(
        () => journal.events(cursor).at(-1) ?? baseline?.head ?? INITIAL_HEAD,
      );
      if (!sameHead(head, current)) {
        throw new StoreError("checkpoint-source-head-changed");
      }
    },
    source,
  };
}

export function fileCheckpointCandidate(
  { previous, tail }: FileCheckpointSource,
  scope: CompactionScope,
  anchor: CheckpointHead,
) {
  return prepareCompactionCheckpoint(tail.events, scope, anchor, previous);
}

/** The head of a source: its last tail event, else its selected checkpoint's head. */
export function sourceHead({
  previous,
  tail,
}: Pick<FileCheckpointSource, "previous" | "tail">): CheckpointHead {
  const { hash, seq } = tail.events.at(-1) ?? previous?.checkpoint.head ?? INITIAL_HEAD;
  return { hash, seq };
}

/** Build the candidate for one exact selection from a complete source at that source's head. */
export type FileCheckpointQualifier = (source: FileCheckpointSource) => {
  readonly checkpoint: CompactionCheckpoint;
  readonly receipt: CheckpointReceipt;
};

/**
 * Qualify fixed evidence at each source's head. The evidence binds an ancestor head, so the same
 * selection qualifies again at a later live head.
 */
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

function retirementGenerations(
  root: string,
  source: Pick<FileCheckpointSource, "previous" | "tail">,
): RetiredGeneration[] {
  const generations: RetiredGeneration[] = [];
  let previous = source.previous;
  let snapshot = source.tail;
  while (true) {
    generations.push({
      ...(previous === undefined
        ? {}
        : { checkpoint: join("journal", `checkpoint-${previous.selection.id}.json`) }),
      prefix: relative(root, tailPath(root, previous?.selection)),
      snapshot,
    });
    if (previous === undefined || isGenerationResetCheckpoint(previous.checkpoint)) {
      break;
    }
    const fence = previous.selection;
    previous = generation(root, predecessor(previous.checkpoint));
    const { baseline, path } = journalFor(root, previous);
    snapshot = retiredFileJournalSnapshot(path, fence, baseline);
  }
  return generations;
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

function sameHead(left: CheckpointHead, right: CheckpointHead): boolean {
  return left.seq === right.seq && left.hash === right.hash;
}

function sameSelection(left?: CheckpointSelection, right?: CheckpointSelection): boolean {
  return left === undefined || right === undefined
    ? left === right
    : canonicalJson(left) === canonicalJson(right);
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
function releaseAfterRefusal(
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
): CheckpointSelection {
  return selectCheckpoint(root, restored, prepared, qualify);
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

/** Open the selected checkpoint and its unfenced ordinary tail. */
export function selectedFileCheckpoint(
  root: string,
): Pick<FileProjection, "assertCurrent" | "checkpoint" | "journal"> | undefined {
  const previous = generation(root, activeSelection(root));
  const { baseline, path } = journalFor(root, previous);
  const journal = readyJournal(path, baseline);
  if (previous === undefined) {
    return undefined;
  }
  const { digest: hash, head } = previous.selection;
  return {
    assertCurrent: () => assertCurrentJournal(path),
    checkpoint: { receipt: { digest: hash, head }, value: previous.checkpoint },
    journal,
  };
}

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

function pruneCandidate(
  root: string,
  qualify: FileHistoryPruneQualifier,
  custody: string,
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
    ranges: retiredFenceRanges(root, source),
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
): FileHistoryPrunePlan {
  const directory = metadata(root);
  const intent = parsePruneIntent(readRegular(join(directory, PRUNE_INTENT)));
  if (intent !== undefined && readPruneReceipt(directory, intent.plan.digest) === undefined) {
    return intent.plan;
  }
  return pruneCandidate(root, qualify, custody).plan;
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

interface FileHistoryPruneOptions {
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
      const candidate = pruneCandidate(root, qualify, options.custody);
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
          const candidate = pruneCandidate(root, qualify, options.custody, intent.plan);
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
