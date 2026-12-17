import { lstatSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { isRecord } from "../../../core/encoding/pyjson.ts";
import { fsyncDirectory, writeDurable } from "../../../core/files/durable.ts";
import { canonicalJson, eventHash, payloadText, sha256 } from "../../eventCodec.ts";
import {
  ensure,
  type JsonObject,
  ReasonedStoreError,
  ROLE,
  type StoredEvent,
} from "../../types.ts";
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

const ROLE_PROJECTIONS = new Set([
  "artifacts",
  "decisions",
  "holds",
  "inbox",
  "messages",
  "project-tasks",
  "questions",
  "requests",
  "sessions",
  "work",
]);
const COORDINATOR_PROJECTIONS = new Set([
  "compaction-policies",
  "cutover",
  "delivery",
  "handoffs",
  "holds",
  "reminders",
  "reviews",
]);

function projectionPath(path: string): boolean {
  const [scope, owner, ...parts] = path.split("/");
  if (scope === "coordinator") {
    return owner !== undefined && COORDINATOR_PROJECTIONS.has(owner) && parts.length > 0;
  }
  // A role's directory is its encoded role key; slug characters need no encoding.
  if (scope !== "roles" || owner === undefined || !ROLE.test(owner.replace("%2F", "/"))) {
    return false;
  }
  return parts.length > 1 && parts[0] !== undefined && ROLE_PROJECTIONS.has(parts[0]);
}

function* projectionFiles(root: string, path: string): Generator<string> {
  const dir = join(root, path);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    return;
  }
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (!SEGMENT.test(name.name) || name.name.startsWith(".")) {
      continue;
    }
    const child = join(path, name.name);
    if (name.isDirectory()) {
      yield* projectionFiles(root, child);
    } else if (name.isFile() && name.name.endsWith(".json")) {
      yield child;
    }
  }
}

/** Record literal paths already named in durable payloads, including paths embedded in prose. */
function referencedProjectionPaths(events: readonly StoredEvent[]): ReadonlySet<string> {
  const references = new Set<string>();
  const pattern = /(?:journal\/tail-[a-f0-9-]+\/)?(?:roles|coordinator)\/[A-Za-z0-9_~.%/-]+\.json/g;
  function visit(value: unknown): void {
    if (typeof value === "string") {
      for (const [path] of value.matchAll(pattern)) {
        references.add(path!);
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      Object.values(value).forEach(visit);
    }
  }
  for (const { payload } of events) {
    visit(payload);
  }
  return references;
}

function messageRecipients(events: readonly StoredEvent[]): ReadonlyMap<string, string> {
  const recipients = new Map<string, string>();
  for (const { kind, payload } of events) {
    const id = payloadText(payload, "id");
    const recipient = payloadText(payload, "to");
    if (
      (kind === "msg.sent" || kind === "msg.imported") &&
      id !== null &&
      recipient !== null &&
      ROLE.test(recipient)
    ) {
      recipients.set(id, recipient);
    }
  }
  return recipients;
}

function projectedMessagePayload(
  event: StoredEvent,
  path: string,
  value: Record<string, unknown>,
  recipients: ReadonlyMap<string, string>,
): JsonObject | undefined {
  const { kind, payload, seq } = event;
  if (kind === "msg.sent" || kind === "msg.imported") {
    const id = payloadText(payload, "id");
    const key = fileRecordId(id);
    const to = id === null ? undefined : recipients.get(id);
    if (key === null || to === undefined) {
      return undefined;
    }
    if (path !== `roles/${encodeURIComponent(to)}/messages/dispositions/${key}/${seq}.json`) {
      return undefined;
    }
    if (kind === "msg.sent") {
      return { from: payloadText(payload, "from"), id, state: "sent", to };
    }
    const projection = { ...payload };
    delete projection.body;
    return projection;
  }
  if (kind !== "msg.collected" && kind !== "inbox.read") {
    return undefined;
  }
  const role = payloadText(payload, "role");
  const exact = kind === "msg.collected";
  const delivered = exact ? [payload.id] : payload.delivered;
  if (role === null || event.actor.role !== role || !Array.isArray(delivered)) {
    return undefined;
  }
  const confirmed = [
    ...new Set(
      delivered.filter(
        (id): id is string =>
          typeof id === "string" && fileRecordId(id) !== null && recipients.get(id) === role,
      ),
    ),
  ];
  const rolePath = `roles/${encodeURIComponent(role)}`;
  if (path === `${rolePath}/inbox/reads/${seq}.json`) {
    return { delivered: confirmed, ...(exact ? { partial: true } : {}), role };
  }
  const id = isRecord(value.payload) ? value.payload.id : undefined;
  if (
    typeof id === "string" &&
    confirmed.includes(id) &&
    path === `${rolePath}/messages/dispositions/${fileRecordId(id)}/${seq}.json`
  ) {
    return { id, state: "delivered" };
  }
  return undefined;
}

function duplicatesCheckpointEvent(
  checkpoint: CompactionCheckpoint,
  recipients: ReadonlyMap<string, string>,
  path: string,
  bytes: Buffer,
  after: number,
  through: number,
): boolean {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (
      !isRecord(value) ||
      typeof value.seq !== "number" ||
      !Number.isSafeInteger(value.seq) ||
      value.seq <= after ||
      value.seq > through
    ) {
      return false;
    }
    const event = checkpoint.entries[value.seq - 1]?.event;
    if (event === undefined) {
      return false;
    }
    const encoded = canonicalJson(value);
    if (canonicalJson(event) === encoded) {
      return true;
    }
    const payload = projectedMessagePayload(event, path, value, recipients);
    // Retain unknown transforms and any extra provenance.
    return payload !== undefined && canonicalJson({ ...event, payload }) === encoded;
  } catch {
    return false;
  }
}

/** Only read single-link files beneath real directories in the already authenticated store root. */
function retirementLeaf(root: string, path: string, optional = false) {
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
  return { fullPath, info };
}

function fileBytes(root: string, path: string, optional = false): Buffer | undefined {
  const leaf = retirementLeaf(root, path, optional);
  return leaf === undefined ? undefined : readFileSync(leaf.fullPath);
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

function changedFile(path: string, reason: string): never {
  // Report an exact path fingerprint without putting artifact names in user-visible errors.
  throw new ReasonedStoreError(
    "history-retirement-files-changed",
    `${reason} path ${sha256(path).slice(0, 16)}`,
  );
}

function requiredBytes(root: string, path: string): Buffer {
  const bytes = fileBytes(root, path);
  return bytes ?? changedFile(path, "planned file missing");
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
    readonly liveTailPrefix?: string;
    readonly ranges: readonly RetiredFenceRange[];
    readonly retireProjections?: boolean;
  },
): FileHistoryRetirementManifest {
  const files = new Map<string, string>();
  const references = historical?.retireProjections
    ? referencedProjectionPaths(historical.events)
    : undefined;
  const recipients = references === undefined ? undefined : messageRecipients(historical!.events);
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
        const path = join(batches, name);
        const first = Number(name.slice(0, 16));
        if (!sequences.has(first)) {
          if (prefix === historical?.liveTailPrefix && first > snapshot.events.at(-1)!.seq) {
            throw new ReasonedStoreError(
              "checkpoint-source-head-changed",
              `new batch after snapshot path ${sha256(path).slice(0, 16)}`,
            );
          }
          changedFile(path, "unqualified batch");
        }
        add(path);
      }
      for (const { key } of snapshot.events) {
        add(join(prefix, "journal", "keys", `${sha256(key)}.json`));
      }
    }
    for (const record of snapshot.records) {
      const path = join(prefix, record.path);
      const bytes = requiredBytes(restored, path);
      if (sha256(bytes) !== record.sha256) {
        changedFile(path, "companion digest mismatch");
      }
      if (
        retiredCompanion(checkpoint, JSON.parse(bytes.toString("utf8")) as unknown) ||
        (references !== undefined &&
          recipients !== undefined &&
          !references.has(path) &&
          !references.has(record.path) &&
          projectionPath(record.path) &&
          duplicatesCheckpointEvent(
            checkpoint,
            recipients,
            record.path,
            bytes,
            0,
            checkpoint.head.seq,
          ))
      ) {
        add(path, bytes);
      }
    }
  }
  if (historical !== undefined) {
    for (const { after, prefix, through } of historical.ranges) {
      if (references !== undefined && recipients !== undefined) {
        for (const directory of ["coordinator", "roles"]) {
          for (const path of projectionFiles(restored, join(prefix, directory))) {
            const relativePath = prefix === "" ? path : path.slice(prefix.length + 1);
            if (
              files.has(path) ||
              references.has(path) ||
              references.has(relativePath) ||
              !projectionPath(relativePath)
            ) {
              continue;
            }
            const bytes = fileBytes(restored, path, true);
            if (
              bytes !== undefined &&
              duplicatesCheckpointEvent(checkpoint, recipients, relativePath, bytes, after, through)
            ) {
              add(path, bytes);
            }
          }
        }
      }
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

/** Count only verified single-link files in this exact retirement plan. */
export function retirementAllocatedBytes(
  root: string,
  manifest: FileHistoryRetirementManifest,
): number {
  let bytes = 0;
  for (const { path } of manifest.files) {
    const leaf = retirementLeaf(root, path) ?? changedFile(path, "measured file missing");
    bytes += leaf.info.blocks * 512;
    ensure(Number.isSafeInteger(bytes), "history-prune-budget-invalid");
  }
  return bytes;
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
    if (bytes === undefined ? !started : sha256(bytes) !== expected) {
      changedFile(
        path,
        bytes === undefined ? "planned file missing" : "retirement digest mismatch",
      );
    }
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
        if (sha256(bytes) !== expected) {
          changedFile(path, "unlink digest mismatch");
        }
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
