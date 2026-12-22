// Canonical JSON, chained event hashes and normalized link sets.
import { createHash } from "node:crypto";

import {
  type JsonObject,
  type MessageLink,
  ReasonedStoreError,
  STORE_SCHEMA,
  type StoredEvent,
  StoreError,
} from "./types.ts";

/** A link or record reference: one token of at most 512 characters. */
export const REF = /^[A-Za-z0-9][A-Za-z0-9._:/#@+-]{0,511}$/;
/** What `REF` accepts, as refusals say it. */
export const REF_FORM =
  "a reference is one word without spaces or commas, such as commit:SHA, work:APP:ID or a path";
const LINK_KIND = /^[a-z][a-z0-9-]{0,31}$/;

/** JSON with object keys sorted at every depth and no whitespace; the hash input form. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new StoreError("invalid-payload");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  throw new StoreError("invalid-payload");
}

/**
 * Freeze a JSON value at every depth, so a check already made on it stays true. An object that is
 * already frozen is taken as frozen at every depth.
 */
export function freezeJson(value: unknown): void {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const member of Object.values(value)) {
      freezeJson(member);
    }
    Object.freeze(value);
  }
}

/** Lower-case hex sha256 of `value`; a string is hashed as UTF-8. */
export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** A payload member when it is a string, else null. */
export function payloadText(payload: JsonObject, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" ? value : null;
}

/** A payload member as JSON text, null when absent. */
export function payloadJson(payload: JsonObject, key: string): string {
  return JSON.stringify(payload[key] ?? null);
}

/** Links sorted by kind then ref, without duplicates, so equal sets compare equal. */
export function normalizeLinks(links: readonly MessageLink[]): MessageLink[] {
  const seen = new Map<string, MessageLink>();
  for (const link of links) {
    if (!LINK_KIND.test(link.kind) || !REF.test(link.ref)) {
      throw new ReasonedStoreError(
        "invalid-link",
        `use KIND:ID with a lowercase KIND; ${REF_FORM}`,
      );
    }
    seen.set(`${link.kind}=${link.ref}`, { kind: link.kind, ref: link.ref });
  }
  return [...seen.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, link]) => link);
}

/** sha256 over the previous hash and the canonical event, so any edit breaks every later link. */
export function eventHash(event: Omit<StoredEvent, "hash">): string {
  return sha256(
    `${event.prevHash}\n${canonicalJson({
      actor: {
        conversation: event.actor.conversation,
        crew: event.actor.crew,
        worker: event.actor.worker,
      },
      at: event.at,
      key: event.key,
      kind: event.kind,
      payload: event.payload,
      schema: STORE_SCHEMA,
      seq: event.seq,
    })}`,
  );
}
