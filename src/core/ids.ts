// Request IDs are RFC 4122 version 5 UUIDs in the URL namespace, byte-identical to Python's
// uuid.uuid5(uuid.NAMESPACE_URL, name), so a request deduplicates against receipts already in
// game state.
import { createHash } from "node:crypto";

export const NAMESPACE_URL = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
export const NAMESPACE_DNS = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

/** A UUID in the canonical lowercase form native receipts, routes and the registry compare. */
export const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A full lowercase SHA-1 Git commit ID: 40 hex characters. */
export const SHA_PATTERN = /^[0-9a-f]{40}$/;
/** A full lowercase Git object ID in either object format: 40 (SHA-1) or 64 (SHA-256) hex characters. */
export const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A lowercase SHA-256 digest: 64 hex characters. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;
/** A work item ID as a pattern source: a prefix, `-` and a sequence of at least four digits. */
export const WORK_ID_SOURCE = "[a-z][a-z0-9]*-[0-9]{4,}";
/** A work item ID, such as `ck-0001`. */
export const WORK_ID = new RegExp(`^${WORK_ID_SOURCE}$`);

export function uuid5(namespace: string, name: string): string {
  const hash = createHash("sha1")
    .update(Buffer.from(namespace.replaceAll("-", ""), "hex"))
    .update(name, "utf8")
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_UUID.test(value);
}

export function canonicalUuid(value: unknown): string {
  if (!isCanonicalUuid(value)) {
    throw new Error("canonical session UUID required");
  }
  return value;
}
