import { lstatSync } from "node:fs";
import { join, relative } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { readJson } from "../../../core/files/durable.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import type { FileProjection } from "../../fileProjection.ts";
import { GENESIS, StoreError } from "../../types.ts";
import {
  assertFileJournalFence,
  type FileJournal,
  type JournalBaseline,
  openFileJournal,
  readFileJournalFence,
  retiredFileJournalSnapshot,
} from "../journal.ts";
import {
  type CheckpointHead,
  type CheckpointPredecessor,
  type CheckpointReceipt,
  type CheckpointSelection,
  type CompactionCheckpoint,
  isGenerationResetCheckpoint,
  verifyCompactionCheckpoint,
} from "./checkpoint.ts";
import type { RetiredGeneration } from "./retirement.ts";

export const ACTIVE = "active-checkpoint.json";
export const INITIAL_HEAD: CheckpointHead = { hash: GENESIS, seq: 0 };
const HEX = /^[a-f0-9]{64}$/;

type JournalSnapshot = ReturnType<FileJournal["snapshot"]>;

export interface FileCheckpointSource {
  readonly archives: readonly string[];
  readonly events: JournalSnapshot["events"];
  readonly previous: CheckpointPredecessor | undefined;
  readonly tail: JournalSnapshot;
}

export function readRegular(path: string): unknown {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file === undefined) {
    return undefined;
  }
  if (!file.isFile() || file.nlink !== 1) {
    throw new StoreError("checkpoint-path-invalid");
  }
  return readJson(path);
}

export function metadata(root: string): string {
  const directory = join(root, "journal");
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new StoreError("checkpoint-journal-unavailable");
  }
  return directory;
}

export function selector(value: unknown): CheckpointSelection {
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

export function digest(value: unknown): string {
  return sha256(canonicalJson(value));
}

export function activeSelection(root: string): CheckpointSelection | undefined {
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

export function tailPath(root: string, previous?: CheckpointSelection): string {
  return previous === undefined ? root : join(root, "journal", `tail-${previous.id}`);
}

export function predecessor(checkpoint: CompactionCheckpoint): CheckpointSelection | undefined {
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

export function generation(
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

export function journalFor(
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

function readyJournal(
  path: string,
  baseline?: JournalBaseline,
  mode?: "inspect",
  checkBinding?: () => void,
): FileJournal {
  assertCurrentJournal(path);
  return openFileJournal(path, baseline, mode, checkBinding);
}

export function archivedDigests(root: string, previous?: CheckpointPredecessor): string[] {
  const ids = new Set<string>();
  const archives: string[] = [];
  let current = previous;
  while (current !== undefined) {
    const { checkpoint, selection } = current;
    if (isGenerationResetCheckpoint(checkpoint) || checkpoint.conversionSource !== undefined) {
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

export function replaySource(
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
    if (isGenerationResetCheckpoint(checkpoint) || checkpoint.conversionSource !== undefined) {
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
export function retirementGenerations(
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

export function sameHead(left: CheckpointHead, right: CheckpointHead): boolean {
  return left.seq === right.seq && left.hash === right.hash;
}

export function sameSelection(left?: CheckpointSelection, right?: CheckpointSelection): boolean {
  return left === undefined || right === undefined
    ? left === right
    : canonicalJson(left) === canonicalJson(right);
}

/** Open the selected checkpoint and its unfenced ordinary tail. */
export function selectedFileCheckpoint(
  root: string,
  mode?: "inspect",
  checkBinding?: () => void,
): Pick<FileProjection, "assertCurrent" | "checkpoint" | "journal"> | undefined {
  const previous = generation(root, activeSelection(root));
  const { baseline, path } = journalFor(root, previous);
  const journal = readyJournal(path, baseline, mode, checkBinding);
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
