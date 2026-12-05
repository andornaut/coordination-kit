import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { fsyncDirectory, writeDurable } from "../../../core/files/durable.ts";
import { canonicalJson, eventHash, payloadText, sha256 } from "../../eventCodec.ts";
import { ensure, type JsonObject, ROLE, type StoredEvent } from "../../types.ts";
import type { FileJournal } from "../journal.ts";
import { fileRecordId } from "../records.ts";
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

export interface RetiredFenceRange {
  readonly prefix: string;
  readonly after: number;
  readonly through: number;
}

const SEGMENT = /^(?:[A-Za-z0-9_~.-]|%[0-9A-F]{2})+$/;
const BATCH = /^\d{16}\.json$/;

/** Only read single-link files beneath real directories in the already authenticated store root. */
function fileBytes(root: string, path: string, optional = false): Buffer | undefined {
  const parts = path.split("/");
  ensure(
    parts.every((part) => SEGMENT.test(part) && !part.startsWith(".")),
    "history-retirement-path-invalid",
  );
  let next = root;
  for (const part of parts.slice(0, -1)) {
    next = join(next, part);
    const info = lstatSync(next, { throwIfNoEntry: false });
    if (optional && !info?.isDirectory()) {
      return undefined;
    }
    ensure(info?.isDirectory(), "history-retirement-path-invalid");
  }
  const fullPath = join(next, parts.at(-1)!);
  const info = lstatSync(fullPath, { throwIfNoEntry: false });
  if (info === undefined || (optional && (!info.isFile() || info.nlink !== 1))) {
    return undefined;
  }
  ensure(info.isFile() && info.nlink === 1, "history-retirement-path-invalid");
  return readFileSync(fullPath);
}

function companionPaths(event: StoredEvent, message: boolean): string[] {
  const role = message
    ? payloadText(event.payload, "from")
    : (payloadText(event.payload, "role") ?? event.actor.role);
  const id = message ? fileRecordId(payloadText(event.payload, "id")) : null;
  const paths = [`legacy/quarantine/${event.seq}.json`];
  if (role !== null && ROLE.test(role) && (!message || id !== null)) {
    const suffix = message ? `messages/originals/${id!}.json` : `inbox/wakes/${event.seq}.json`;
    paths.push(`roles/${encodeURIComponent(role)}/${suffix}`);
  }
  return paths;
}

function authenticatedCompanion(bytes: Buffer, event: StoredEvent): unknown {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    const { actor, at, hash, key, kind, prevHash, seq } = event;
    if (
      isRecord(value) &&
      isRecord(value.payload) &&
      value.at === at &&
      value.hash === hash &&
      value.key === key &&
      value.kind === kind &&
      value.prevHash === prevHash &&
      value.seq === seq &&
      canonicalJson(value.actor) === canonicalJson(actor) &&
      eventHash({ actor, at, key, kind, payload: value.payload as JsonObject, prevHash, seq }) ===
        hash
    ) {
      return value;
    }
  } catch {
    // An unrecognised historical sidecar remains in place.
  }
  return undefined;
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
  historical?: {
    readonly events: readonly StoredEvent[];
    readonly ranges: readonly RetiredFenceRange[];
  },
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
  if (historical !== undefined) {
    for (const { after, prefix, through } of historical.ranges) {
      for (let position = after; position < through; position += 1) {
        const entry = checkpoint.entries[position]!;
        const event = historical.events[position]!;
        const message = event.kind === "msg.sent" || event.kind === "msg.imported";
        if (
          entry.transportRetired !== true &&
          (!message || entry.reducedDigest === undefined || entry.event.payload.body !== undefined)
        ) {
          continue;
        }
        for (const relativePath of companionPaths(event, message)) {
          const path = join(prefix, relativePath);
          if (files.has(path)) {
            continue;
          }
          const bytes = fileBytes(restored, path, true);
          if (
            bytes !== undefined &&
            retiredCompanion(checkpoint, authenticatedCompanion(bytes, event))
          ) {
            add(path, bytes);
          }
        }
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

/** A completed no-copy receipt replaces the resumable unlink marker. */
export function clearHistoryRetirementMarker(
  root: string,
  selection: CheckpointSelection,
  manifest: FileHistoryRetirementManifest,
): void {
  if (retirementStarted(root, selection, manifest)) {
    const path = join(root, markerFor(selection, manifest).path);
    unlinkSync(path);
    fsyncDirectory(dirname(path));
  }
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
