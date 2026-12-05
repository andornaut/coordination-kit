import { isCanonicalUuid } from "../core/ids.ts";
import { sha256 } from "./eventCodec.ts";
import { type StoredEvent, StoreError } from "./types.ts";

export interface LegacyArchiveMetadata {
  readonly provenance: "import-only" | "recipient-closed";
  readonly completionFingerprints: readonly string[];
}

export interface LegacyArchiveScope {
  readonly legacyArchiveMessageIds?: ReadonlySet<string>;
}

const COMPLETE = /complete/i;

/** These exact predicates also drive legacy ingest's earliest-message lookup. */
export function matchesLegacyCompletion(body: string, sha: string): boolean {
  return COMPLETE.test(body) && body.includes(sha);
}

export function legacyCompletionFingerprint(sha: string): string {
  return sha256(`legacy-completion:\n${sha}`);
}

function completionFingerprints(body: string): readonly string[] {
  if (!COMPLETE.test(body)) {
    return [];
  }
  const fingerprints = new Set<string>();
  // The runner accepts lowercase 40- and 64-character SHAs. Ingest matches substrings,
  // so any aligned or overlapping window of those lengths can affect a future lookup.
  for (const [run] of body.matchAll(/[0-9a-f]{40,}/g)) {
    for (const length of [40, 64]) {
      for (let index = 0; index + length <= run.length; index++) {
        fingerprints.add(legacyCompletionFingerprint(run.slice(index, index + length)));
      }
    }
  }
  return [...fingerprints].sort();
}

type Closes = ReadonlyMap<string, StoredEvent | null>;

export function legacyArchiveCloses(
  events: readonly StoredEvent[],
  originals: ReadonlySet<string> | undefined,
): Closes {
  const closes = new Map<string, StoredEvent | null>();
  if (originals === undefined || originals.size === 0) {
    return closes;
  }
  for (const event of events) {
    const { id } = event.payload;
    if (event.kind === "msg.closed" && typeof id === "string" && originals.has(id)) {
      closes.set(id, closes.has(id) ? null : event);
    }
  }
  return closes;
}

function terminal(value: unknown): boolean {
  return value === "handled" || value === "superseded";
}

/** Archive provenance describes the evidence that exists. It does not rewrite lifecycle events. */
export function buildLegacyArchiveMetadata(
  event: StoredEvent,
  closes: Closes,
): LegacyArchiveMetadata {
  const { body, id, state, to } = event.payload;
  const imported = event.kind === "msg.imported";
  if (
    (!imported && event.kind !== "msg.sent") ||
    typeof id !== "string" ||
    typeof body !== "string" ||
    typeof to !== "string"
  ) {
    throw new StoreError("checkpoint-legacy-archive-unqualified");
  }
  const close = closes.get(id);
  const authenticated =
    close !== undefined &&
    close !== null &&
    close.seq > event.seq &&
    close.key === `msg.closed:${id}` &&
    close.actor.role === to &&
    isCanonicalUuid(close.actor.nativeId) &&
    close.actor.worker === undefined &&
    terminal(close.payload.state);
  if (!authenticated && (close !== undefined || !imported || !terminal(state))) {
    throw new StoreError("checkpoint-legacy-archive-unqualified");
  }
  return {
    completionFingerprints: imported ? completionFingerprints(body) : [],
    provenance: authenticated ? "recipient-closed" : "import-only",
  };
}
