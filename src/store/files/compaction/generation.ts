import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { readJson, writeDurable } from "../../../core/files/durable.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import type { FileProjection } from "../../fileProjection.ts";
import { GENESIS, ReasonedStoreError, StoreError } from "../../types.ts";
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
  reserveFileJournalHead,
  retiredFileJournalSnapshot,
} from "../journal.ts";
import {
  type CheckpointHead,
  type CheckpointPredecessor,
  type CheckpointReceipt,
  type CheckpointSelection,
  type CompactionCheckpoint,
  prepareCompactionCheckpoint,
  verifyCompactionCheckpoint,
} from "./checkpoint.ts";
import type { CompactionScope } from "./plan.ts";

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
  assertRestorePrefix(restoreDigest, baseHead, { archives, previous }, journal);
  const { checkpoint } = qualify(restoredSource);
  return {
    baseHead,
    id: randomUUID(),
    registryRevision: checkpoint.registryRevision,
    restoreDigest,
  };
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
  const { baseHead, id, registryRevision, restoreDigest } = prepared;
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
  mustBeSourceOrSelected();
  qualify(restoredSource);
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
    if (reservation !== undefined && !sameHead(reservation.head, sourceHead({ previous, tail }))) {
      throw new StoreError("checkpoint-source-head-changed");
    }
    assertRestorePrefix(restoreDigest, baseHead, { archives, previous }, journal);
    const events = [
      ...(previous?.checkpoint.entries.map(({ event }) => event) ?? []),
      ...tail.events,
    ];
    const { checkpoint, receipt } = requalify(qualify, { archives, events, previous, tail });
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
