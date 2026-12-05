import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { fsyncDirectory, writeDurable } from "../../../core/files/durable.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import { ensure } from "../../types.ts";
import type { FileJournal } from "../journal.ts";
import type { CheckpointSelection, CompactionCheckpoint } from "./checkpoint.ts";

export interface FileHistoryRetirementManifest {
  readonly digest: string;
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
}

export interface RetiredGeneration {
  readonly prefix: string;
  readonly snapshot: ReturnType<FileJournal["snapshot"]>;
  readonly checkpoint?: string;
}

const SEGMENT = /^(?:[A-Za-z0-9_~.-]|%[0-9A-F]{2})+$/;
const BATCH = /^\d{16}\.json$/;

/** Only read single-link files beneath real directories in the already authenticated store root. */
function fileBytes(root: string, path: string): Buffer | undefined {
  const parts = path.split("/");
  ensure(
    parts.every((part) => SEGMENT.test(part) && !part.startsWith(".")),
    "history-retirement-path-invalid",
  );
  let next = root;
  for (const part of parts.slice(0, -1)) {
    next = join(next, part);
    const info = lstatSync(next, { throwIfNoEntry: false });
    ensure(info?.isDirectory(), "history-retirement-path-invalid");
  }
  const fullPath = join(next, parts.at(-1)!);
  const info = lstatSync(fullPath, { throwIfNoEntry: false });
  if (info === undefined) {
    return undefined;
  }
  ensure(info.isFile() && info.nlink === 1, "history-retirement-path-invalid");
  return readFileSync(fullPath);
}

function requiredBytes(root: string, path: string): Buffer {
  const bytes = fileBytes(root, path);
  ensure(bytes !== undefined, "history-retirement-files-changed");
  return bytes;
}

function retiredCompanion(checkpoint: CompactionCheckpoint, original: unknown): boolean {
  if (
    !isRecord(original) ||
    typeof original.seq !== "number" ||
    !Number.isSafeInteger(original.seq) ||
    original.seq < 1
  ) {
    return false;
  }
  const entry = checkpoint.entries[original.seq - 1];
  if (
    entry === undefined ||
    entry.event.seq !== original.seq ||
    entry.event.hash !== original.hash ||
    entry.event.kind !== original.kind
  ) {
    return false;
  }
  if (entry.transportRetired === true) {
    return true;
  }
  return (
    (entry.event.kind === "msg.sent" || entry.event.kind === "msg.imported") &&
    entry.reducedDigest !== undefined &&
    entry.event.payload.body === undefined &&
    isRecord(original.payload) &&
    typeof original.payload.body === "string"
  );
}

/** Derive an exact, deterministic allowlist from verified generations of the pre-reset restore. */
export function historyRetirementManifest(
  restored: string,
  checkpoint: CompactionCheckpoint,
  generations: readonly RetiredGeneration[],
): FileHistoryRetirementManifest {
  const files = new Map<string, string>();
  const add = (path: string, bytes = requiredBytes(restored, path)) => {
    ensure(!files.has(path), "history-retirement-manifest-invalid");
    files.set(path, sha256(bytes));
  };
  for (const { checkpoint: checkpointFile, prefix, snapshot } of generations) {
    if (checkpointFile !== undefined) {
      add(checkpointFile);
    }
    if (snapshot.events.length > 0) {
      const batches = join(prefix, "journal", "batches");
      const sequences = new Set(snapshot.events.map(({ seq }) => seq));
      for (const name of readdirSync(join(restored, batches)).filter((name) => BATCH.test(name))) {
        ensure(sequences.has(Number(name.slice(0, 16))), "history-retirement-files-changed");
        add(join(batches, name));
      }
      for (const { key } of snapshot.events) {
        add(join(prefix, "journal", "keys", `${sha256(key)}.json`));
      }
    }
    for (const record of snapshot.records) {
      const path = join(prefix, record.path);
      const bytes = requiredBytes(restored, path);
      ensure(sha256(bytes) === record.sha256, "history-retirement-files-changed");
      if (retiredCompanion(checkpoint, JSON.parse(bytes.toString("utf8")) as unknown)) {
        add(path, bytes);
      }
    }
  }
  const ordered = [...files]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([path, hash]) => ({ path, sha256: hash }));
  return { digest: sha256(canonicalJson(ordered)), files: ordered };
}

export function assertHistoryRetirementManifest(
  supplied: FileHistoryRetirementManifest,
  expected: FileHistoryRetirementManifest,
): void {
  ensure(
    supplied.digest === expected.digest &&
      sha256(canonicalJson(supplied.files)) === expected.digest,
    "history-retirement-manifest-invalid",
  );
}

function markerFor(selection: CheckpointSelection, manifest: FileHistoryRetirementManifest) {
  return {
    bytes: Buffer.from(
      `${canonicalJson({ manifestDigest: manifest.digest, schema: 1, selection })}\n`,
    ),
    path: join("journal", `history-retirement-${selection.id}.json`),
  };
}

function retirementStarted(
  root: string,
  selection: CheckpointSelection,
  manifest: FileHistoryRetirementManifest,
): boolean {
  const marker = markerFor(selection, manifest);
  const found = fileBytes(root, marker.path);
  ensure(found === undefined || found.equals(marker.bytes), "history-retirement-custody-changed");
  return found !== undefined;
}

export function assertHistoryRetirementFiles(
  root: string,
  manifest: FileHistoryRetirementManifest,
  selection?: CheckpointSelection,
): void {
  const started = selection !== undefined && retirementStarted(root, selection, manifest);
  for (const { path, sha256: expected } of manifest.files) {
    const bytes = fileBytes(root, path);
    ensure(
      bytes === undefined ? started : sha256(bytes) === expected,
      "history-retirement-files-changed",
    );
  }
}

/** The verified immutable allowlist can resume after an interruption, including partial removal. */
export function unlinkHistoryRetirementFiles(
  root: string,
  manifest: FileHistoryRetirementManifest,
  selection: CheckpointSelection,
) {
  assertHistoryRetirementFiles(root, manifest, selection);
  const marker = markerFor(selection, manifest);
  if (!retirementStarted(root, selection, manifest)) {
    writeDurable(join(root, marker.path), marker.bytes);
  }
  const directories = new Set<string>();
  let alreadyAbsent = 0;
  let removed = 0;
  try {
    for (const { path, sha256: expected } of manifest.files) {
      const bytes = fileBytes(root, path);
      const fullPath = join(root, path);
      if (bytes === undefined) {
        alreadyAbsent += 1;
      } else {
        ensure(sha256(bytes) === expected, "history-retirement-files-changed");
        unlinkSync(fullPath);
        removed += 1;
      }
      directories.add(dirname(fullPath));
    }
  } finally {
    for (const directory of directories) {
      fsyncDirectory(directory);
    }
  }
  return { alreadyAbsent, removed };
}
