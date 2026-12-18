// The channel server's status file: `.coordination-kit/channel/roles/<role>.json`, written when
// `claude channel` resolves its binding and rewritten after it verifies /clear lineage to a
// replacement. It is keyed by role, so `harness doctor` finds it after a /clear rebind. It names
// the binding the server serves, the CLI version and dist digest it loaded and its launch
// command, so both can report what a session is running and whether its channel follows the
// current binding without contacting it.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { ROLE_KEY_PATTERN } from "../../core/address.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { stateDirectory } from "../../core/configuration/stateDirectory.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { readJsonIfExists, writeJsonDurable } from "../../core/files/durable.ts";
import { isCanonicalUuid } from "../../core/ids.ts";

interface ChannelStatus {
  readonly schema: 2;
  readonly role: string;
  /** The last Claude binding the channel proved it serves. */
  readonly conversation: string;
  readonly version: string;
  readonly distSha256: string;
  readonly pid: number;
  readonly startedAt: string;
  /** The server's own argv: the executable, then its arguments. */
  readonly argv: readonly string[];
}

function channelStatusPath(layout: Layout, role: string, root?: string): string {
  if (!ROLE_KEY_PATTERN.test(role)) {
    throw new Error("channel status needs a role name");
  }
  return join(root ?? stateDirectory(layout), "channel", "roles", `${role}.json`);
}

/** Write the status atomically; a failure never stops the channel. */
export function writeChannelStatus(layout: Layout, status: ChannelStatus): boolean {
  try {
    const path = channelStatusPath(layout, status.role);
    mkdirSync(dirname(path), { mode: 0o700, recursive: true });
    writeJsonDurable(path, status);
    return true;
  } catch {
    return false;
  }
}

/** The status file as read: absent, unreadable (including malformed), or its valid content. */
type ChannelStatusRead =
  | { readonly state: "missing" }
  | { readonly state: "unreadable" }
  | { readonly state: "read"; readonly status: ChannelStatus };

function readChannelStatusFile(layout: Layout, role: string, root?: string): ChannelStatusRead {
  let value: unknown;
  try {
    value = readJsonIfExists(channelStatusPath(layout, role, root));
  } catch {
    return { state: "unreadable" };
  }
  if (value === undefined) {
    return { state: "missing" };
  }
  if (
    !isRecord(value) ||
    value.schema !== 2 ||
    value.role !== role ||
    !isCanonicalUuid(value.conversation) ||
    typeof value.version !== "string" ||
    typeof value.distSha256 !== "string" ||
    !Number.isSafeInteger(value.pid) ||
    typeof value.startedAt !== "string" ||
    !Array.isArray(value.argv) ||
    !value.argv.every((item) => typeof item === "string")
  ) {
    return { state: "unreadable" };
  }
  return { state: "read", status: value as unknown as ChannelStatus };
}

/** The recorded status, or null when it is absent, unreadable or malformed. */
export function readChannelStatus(layout: Layout, role: string): ChannelStatus | null {
  const read = readChannelStatusFile(layout, role);
  return read.state === "read" ? read.status : null;
}

/**
 * Whether a Claude role's channel resolved to its current binding: `current` when the status file
 * names `binding`, `stale` when it names another conversation, `missing` when the channel wrote
 * none and `unreadable` when the file or its directory cannot be read or is malformed. A status
 * file shows that a channel resolved its role, never that it is still connected.
 */
export type ChannelResolution =
  | { readonly state: "missing" }
  | { readonly state: "unreadable" }
  | { readonly state: "current"; readonly status: ChannelStatus }
  | { readonly state: "stale"; readonly status: ChannelStatus };

export function channelResolution(
  layout: Layout,
  role: string,
  binding: string | null,
  root?: string,
): ChannelResolution {
  const read = readChannelStatusFile(layout, role, root);
  if (read.state !== "read") {
    return read;
  }
  return read.status.conversation === binding
    ? { state: "current", status: read.status }
    : { state: "stale", status: read.status };
}

/** The digest a CLI run from source records: it runs no dist/cli.js. */
const SOURCE_DIGEST = "0".repeat(64);

function installedVersion(entry: string): string | null {
  if (basename(entry) !== "cli.js" || basename(dirname(entry)) !== "dist") {
    return null;
  }
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(join(dirname(dirname(entry)), "package.json"), "utf8"),
    );
    return isRecord(manifest) && typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

function installedDigest(entry: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(entry)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Whether the role's channel server runs code other than the package now installed where it
 * started: the version in the package.json beside its `dist/cli.js`, or that file's digest,
 * differs from the version and digest the server recorded. A server whose installed package
 * cannot be read is not called stale.
 */
export function channelServerStale(layout: Layout, role: string): boolean {
  const status = readChannelStatus(layout, role);
  const entry = status?.argv[1];
  if (status === null || entry === undefined) {
    return false;
  }
  const version = installedVersion(entry);
  if (version !== null && version !== status.version) {
    return true;
  }
  if (status.distSha256 === SOURCE_DIGEST) {
    return false;
  }
  const digest = installedDigest(entry);
  return digest !== null && digest !== status.distSha256;
}
