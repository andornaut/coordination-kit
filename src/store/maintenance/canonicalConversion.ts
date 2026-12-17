// Detached conversion only. The caller qualifies the selected source, owns the writer
// fence and builds a new checkpoint. Nothing here selects or opens a store.
import { isRecord } from "../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import type { Registry, RegistryDraft, RoleRecord } from "../../registry/schema.ts";
import { canonicalJson, eventHash, sha256 } from "../eventCodec.ts";
import {
  type CheckpointEntry,
  isRetirableTransportEvent,
  verifyCompactionCheckpoint,
} from "../files/compaction/checkpoint.ts";
import type { FileCheckpointSource } from "../files/compaction/generationSource.ts";
import { legacyArchiveCloses } from "../legacyArchive.ts";
import { handoffHoldId } from "../projections/handoffs.ts";
import { ensure, GENESIS, type Json, type JsonObject, type StoredEvent } from "../types.ts";

const oldRole = "game-coordinator";
const newRole = "games-workspace";
const role = (value: string) => (value === oldRole ? newRole : value);
const hashPattern = /^[a-f0-9]{64}$/;

export function canonicalStatePath(path: string): string {
  return path
    .replace(/^var\/games\//, "var/apps/")
    .replace(/^\.coordination-kit\/game-dev(?=\/|$)/, ".coordination-kit/reviews")
    .replace(/^((?:\.coordination-kit\/|var\/)?handoffs\/)games\//, "$1apps/")
    .replace(
      /^((?:\.coordination-kit\/|var\/)?handoffs\/)game-coordinator(?=\/|$)/,
      "$1games-workspace",
    );
}

function mappedRoles(values: readonly string[]) {
  const result = values.map(role);
  ensure(new Set(result).size === result.length, "conversion-role-collision");
  return result;
}

type PredecessorRegistry = Omit<Registry, "roles"> & {
  readonly roles: Readonly<Record<string, RoleRecord & { readonly publicName?: string }>>;
};

/** Pure draft. The installing writer supplies the new revision and timestamp. */
export function canonicalRegistry(source: PredecessorRegistry): Registry {
  const draft = structuredClone(source) as RegistryDraft;
  const record = draft.roles[oldRole];
  if (record) {
    ensure(!Object.hasOwn(draft.roles, newRole), "conversion-role-collision");
    delete draft.roles[oldRole];
    draft.roles[newRole] = record;
  }
  for (const [key, value] of Object.entries(draft.roles)) {
    if ("publicName" in value) {
      ensure(
        typeof value.publicName === "string" && role(value.publicName) === key,
        "conversion-unmapped-address",
      );
      Reflect.deleteProperty(value, "publicName");
    }
    if (value.activation?.checkpoint) {
      value.activation = {
        ...value.activation,
        checkpoint: canonicalStatePath(value.activation.checkpoint),
      };
    }
  }
  for (const operation of Object.values(draft.operations)) {
    operation.busOwner = role(operation.busOwner);
  }
  for (const transfer of draft.transfers) {
    transfer.roles = mappedRoles(transfer.roles);
    transfer.checkpoint = canonicalStatePath(transfer.checkpoint);
  }
  return draft;
}

const roleFields = new Set([
  "role",
  "owner",
  "blockOwner",
  "ownerRole",
  "requiredOwner",
  "parentRole",
  "recipient",
  "issuer",
  "sender",
  "by",
  "actor",
  "busOwner",
]);
const roleLists = new Set(["roles", "claudeRoles", "workerParents"]);
const appEvents = new Set(["bus.event", "bus.complete", "review.brief"]);

interface ConversionContext {
  readonly holds: ReadonlyMap<string, string>;
  readonly hashes: ReadonlyMap<string, string>;
  readonly citations: HashCitation[];
}

export interface HashCitation {
  readonly seq: number;
  readonly field: string;
  readonly sourceHash: string;
  readonly kind: "semantic-revision" | "review-brief" | "opaque";
}

// Keep IDs, free text, approvals, legacy provenance and native receipts opaque.
// Only a typed reference can adopt a new hash. Report other exact source-hash
// matches so the checkpoint builder can qualify them before selection.
function payloadFor(context: ConversionContext, event: StoredEvent): JsonObject {
  const { kind, payload, seq } = event;
  const review = kind === "review.brief";
  function visit(value: Json, field: string, parent: string, object: JsonObject): Json {
    if (typeof value === "string") {
      if (context.hashes.has(value)) {
        const citation =
          field === "briefHash"
            ? "review-brief"
            : field === "revision" && kind === "project-task.ready"
              ? "semantic-revision"
              : "opaque";
        context.citations.push({ field, kind: citation, seq, sourceHash: value });
        if (citation === "review-brief") {
          return context.hashes.get(value)!;
        }
      }
      if (
        roleFields.has(field) ||
        roleLists.has(field) ||
        ((field === "from" || field === "to") &&
          (kind.startsWith("msg.") || parent === "unread")) ||
        (field === "id" && object.kind === "registry")
      ) {
        return role(value);
      }
      if (
        field === "scope" &&
        (kind.startsWith("hold.") || kind.startsWith("compaction.") || review)
      ) {
        return value === `role:${oldRole}` ? `role:${newRole}` : value.replace(/^game:/, "app:");
      }
      if (field === "checkpoint") {
        return canonicalStatePath(value);
      }
      if (
        field === "hold" ||
        (field === "id" && (kind.startsWith("hold.") || object.kind === "hold"))
      ) {
        return context.holds.get(value) ?? value;
      }
      if (field === "kind" && parent === "target" && value === "game") {
        return "app";
      }
      return value;
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (Array.isArray(value)) {
      const list = (value as readonly Json[]).map((child) => visit(child, field, parent, object));
      if (roleLists.has(field)) {
        ensure(
          new Set(list.map((item) => (typeof item === "string" ? item : (item as JsonObject).role)))
            .size === list.length,
          "conversion-role-collision",
        );
      }
      return list;
    }
    const row = value as JsonObject;
    if (field === "legacy" || field === "codexReceipt" || field === "approval") {
      return row;
    }
    const result = new Map<string, Json>();
    for (const [key, child] of Object.entries(row)) {
      let name = field === "byRole" ? role(key) : key;
      if (
        ((field === "" && appEvents.has(kind)) ||
          (field === "target" && (row.kind === "app" || row.kind === "game"))) &&
        ["game", "gameId", "app"].includes(key)
      ) {
        name = "appId";
      }
      if (review && field === "" && key === "gameName") {
        name = "appName";
      }
      const next = visit(child, key, field, row);
      ensure(
        !result.has(name) || (name === "appId" && result.get(name) === next),
        "conversion-field-collision",
      );
      result.set(name, next);
    }
    return Object.fromEntries(result);
  }
  const result = visit(payload, "", "", payload) as Record<string, Json>;
  // The caller has verified checkout continuity. Only the parent is a portable
  // link. Own repository, reciprocal finishes and evidence keys identify source rows.
  const parent = result.parent;
  if (kind === "work.started" && isRecord(parent) && parent.repository === "game-coordinator") {
    result.parent = { ...parent, repository: "games-workspace" };
  }
  if (appEvents.has(kind)) {
    ensure(
      typeof result.appId === "string" && result.appId.length > 0,
      "conversion-app-unverified",
    );
  }
  if (kind === "project-task.ready") {
    const revision = payload.revision ?? event.hash;
    ensure(
      typeof revision === "string" && hashPattern.test(revision),
      "conversion-invalid-revision",
    );
    result.revision = revision;
    if (payload.revision == null) {
      context.citations.push({
        field: "revision",
        kind: "semantic-revision",
        seq,
        sourceHash: revision,
      });
    }
  }
  if (kind === "wake.claimed" && payload.role === oldRole && payload.harness === "codex") {
    const format = payload.textFormat;
    if (
      payload.noticeRole === newRole &&
      (format === "action-address-v1" || format === "action-address-v2")
    ) {
      delete result.noticeRole;
      result.textFormat = format.replace("action-address-", "action-");
    } else if (format === "action-v1" || format === "action-v2") {
      // Historical text is evidence, never a routing alias.
      result.noticeRole = oldRole;
      result.textFormat = format.replace("action-", "action-address-");
    }
  }
  return result;
}

function keyFor(holds: ReadonlyMap<string, string>, { key, kind, payload }: StoredEvent): string {
  if (
    kind === "inbox.read" ||
    kind === "wake.rearmed" ||
    kind === "handoff.ready" ||
    kind === "handoff.active"
  ) {
    const parts = key.split(":");
    const index =
      kind === "inbox.read" || (kind === "wake.rearmed" && parts[1] !== "review")
        ? 1
        : parts.length - 1;
    if (parts[0] === kind && parts[index] === oldRole) {
      parts[index] = newRole;
    }
    return parts.join(":");
  }
  if (
    (kind === "hold.set" || kind === "hold.released") &&
    typeof payload.id === "string" &&
    key === `${kind}:${payload.id}`
  ) {
    return `${kind}:${holds.get(payload.id) ?? payload.id}`;
  }
  return key;
}

function verifyEntry(entry: CheckpointEntry) {
  const { bodyRetired, event, legacyArchive, reducedDigest, transportRetired } = entry;
  if (reducedDigest === undefined) {
    ensure(
      !bodyRetired && !legacyArchive && !transportRetired && eventHash(event) === event.hash,
      "conversion-source-hash",
    );
    return;
  }
  ensure(
    hashPattern.test(event.hash) && sha256(canonicalJson(event)) === reducedDigest,
    "conversion-reduced-digest",
  );
  if (transportRetired) {
    ensure(
      isRetirableTransportEvent(event.kind) &&
        !bodyRetired &&
        !legacyArchive &&
        !Object.keys(event.payload).length,
      "conversion-transport",
    );
    return;
  }
  const imported = event.kind === "msg.imported";
  if (imported || event.kind === "msg.sent") {
    ensure(event.payload.body === undefined, "conversion-retired-body");
  } else {
    ensure(
      !legacyArchive &&
        !bodyRetired &&
        ((event.kind === "bus.event" && event.payload.detail === undefined) ||
          (event.kind === "session.started" && event.payload.cwd === undefined)),
      "conversion-reduction",
    );
  }
  if (legacyArchive) {
    const { completionFingerprints: prints, provenance } = legacyArchive;
    ensure(
      typeof event.payload.id === "string" &&
        typeof event.payload.to === "string" &&
        (provenance === "recipient-closed" || (imported && provenance === "import-only")) &&
        Array.isArray(prints) &&
        (imported || prints.length === 0) &&
        prints.every(
          (v, i) => typeof v === "string" && hashPattern.test(v) && (!i || prints[i - 1]! < v),
        ),
      "conversion-archive",
    );
  }
}

// A rename must never turn an unrelated close into recipient authority. Verify
// both sides using the original archive qualification rules, without expired bodies.
function verifyArchiveClosures(entries: readonly CheckpointEntry[]) {
  const originals = entries.filter((entry) => entry.legacyArchive !== undefined);
  if (!originals.length) {
    return;
  }
  const ids = new Set(originals.map(({ event }) => event.payload.id as string));
  const closes = legacyArchiveCloses(
    entries.map((entry) => entry.event),
    ids,
  );
  const terminal = (state: Json | undefined) => state === "handled" || state === "superseded";
  for (const { event, legacyArchive } of originals) {
    const { id, state, to } = event.payload;
    const close = closes.get(id as string);
    ensure(
      legacyArchive!.provenance === "import-only"
        ? close === undefined && terminal(state)
        : close &&
            close.seq > event.seq &&
            close.key === `msg.closed:${String(id)}` &&
            close.actor.role === to &&
            isCanonicalUuid(close.actor.nativeId) &&
            close.actor.worker === undefined &&
            terminal(close.payload.state),
      "conversion-archive-closure",
    );
  }
}

export function convertCanonicalHistory(source: Pick<FileCheckpointSource, "previous" | "tail">) {
  const prior = source.previous;
  const checkpoint = prior && verifyCompactionCheckpoint(prior.checkpoint, prior.selection);
  const prefix = checkpoint?.entries ?? [];
  ensure(
    !checkpoint ||
      (prefix.length === checkpoint.head.seq && prefix.at(-1)?.event.hash === checkpoint.head.hash),
    "conversion-checkpoint-head",
  );
  const entries: CheckpointEntry[] = [];
  const hashes = new Map<string, string>();
  const citations: HashCitation[] = [];
  const holds = new Map<string, string>();
  const context = { citations, hashes, holds };
  const keys = new Set<string>();
  let previous = GENESIS;
  let prevHash = GENESIS;
  for (let index = 0; index < prefix.length + source.tail.events.length; index++) {
    const entry: CheckpointEntry = prefix[index] ?? {
      event: source.tail.events[index - prefix.length]!,
    };
    const { event } = entry;
    ensure(
      event.seq === entries.length + 1 && event.prevHash === previous && !hashes.has(event.hash),
      "conversion-source-chain",
    );
    verifyEntry(entry);
    if (
      event.kind === "handoff.ready" &&
      event.payload.role === oldRole &&
      typeof event.payload.id === "string"
    ) {
      const id = event.payload.id;
      const hold = handoffHoldId(id, oldRole);
      ensure(event.payload.hold === hold, "conversion-handoff");
      holds.set(hold, handoffHoldId(id, newRole));
    }
    const key = keyFor(holds, event);
    ensure(key && !keys.has(key), "conversion-key-collision");
    keys.add(key);
    const actor = {
      ...event.actor,
      role: event.actor.role === null ? null : role(event.actor.role),
    };
    const draft = { ...event, actor, key, payload: payloadFor(context, event), prevHash };
    // A reduced envelope cannot reproduce the missing original bytes. Its hash
    // remains the source commitment. The new checkpoint authenticates its digest.
    const reduced = entry.reducedDigest !== undefined;
    const converted = { ...draft, hash: reduced ? event.hash : eventHash(draft) };
    entries.push(
      reduced
        ? {
            ...entry,
            ...(entry.legacyArchive ? { legacyArchive: structuredClone(entry.legacyArchive) } : {}),
            event: converted,
            reducedDigest: sha256(canonicalJson(converted)),
          }
        : { event: converted },
    );
    hashes.set(event.hash, converted.hash);
    previous = event.hash;
    prevHash = converted.hash;
  }
  verifyArchiveClosures(prefix);
  verifyArchiveClosures(entries);
  return { citations, entries, hashes, head: { hash: prevHash, seq: entries.length } };
}
