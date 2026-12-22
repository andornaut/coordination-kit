// The channel server's status file: `.coordination-kit/channel/roles/<role>.json`, written when
// `claude channel` resolves its binding and rewritten after it verifies /clear lineage to a
// replacement. It is keyed by role, so `harness doctor` finds it after a /clear rebind. It names
// the binding the server serves, the CLI version and dist digest it loaded and its launch
// command, so both can report what a session is running and whether its channel follows the
// current binding without contacting it.
import { mkdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { ROLE_KEY_PATTERN } from "../../core/address.ts";
import { SOURCE_DIGEST } from "../../core/cli/version.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { stateDirectory } from "../../core/configuration/stateDirectory.ts";
import { readJsonIfExists, writeJsonDurable } from "../../core/files/durable.ts";
import { isCanonicalUuid, sha256Hex } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";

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
  /** Present when the server replaces itself with a newly installed CLI. */
  readonly replaces?: true;
}

export function channelStatusPath(layout: Layout, role: string): string {
  if (!ROLE_KEY_PATTERN.test(role)) {
    throw new Error("channel status needs a role name");
  }
  return join(stateDirectory(layout), "channel", "roles", `${role}.json`);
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

/** The recorded status, or null when it is absent, unreadable or malformed. */
export function readChannelStatus(layout: Layout, role: string): ChannelStatus | null {
  let value: unknown;
  try {
    value = readJsonIfExists(channelStatusPath(layout, role));
  } catch {
    return null;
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
    return null;
  }
  return value as unknown as ChannelStatus;
}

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
    return sha256Hex(readFileSync(entry));
  } catch {
    return null;
  }
}

/** How long after an install a server that replaces itself may still run the earlier code. */
const CHANGEOVER_MS = 60_000;

/** Whether the file at `entry` was installed less than CHANGEOVER_MS before `now`. */
function justInstalled(entry: string, now: number): boolean {
  try {
    // An install may preserve the packed modification time, but never the change time.
    return now - statSync(entry).ctimeMs < CHANGEOVER_MS;
  } catch {
    return false;
  }
}

/**
 * Whether the role's channel server runs code other than the package now installed where it
 * started: the version in the package.json beside its `dist/cli.js`, or that file's digest,
 * differs from the version and digest the server recorded. A server whose installed package
 * cannot be read is not called stale, nor is one that replaces itself during the changeover: the
 * new process announces a wake written meanwhile.
 */
export function channelServerStale(layout: Layout, role: string, now: number): boolean {
  const status = readChannelStatus(layout, role);
  const entry = status?.argv[1];
  if (
    status === null ||
    entry === undefined ||
    (status.replaces === true && justInstalled(entry, now))
  ) {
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

/** `path` as the process with working directory `cwd` reads it, or null when it cannot. */
function resolvedFrom(cwd: string | null, path: string): string | null {
  try {
    return realpathSync(cwd === null ? path : resolve(cwd, path));
  } catch {
    return null;
  }
}

/**
 * Whether the role's channel server still runs: the recorded PID is alive and is still that
 * server, its command line ending with the recorded script and arguments. A reused PID runs
 * another command. Linux only: without `/proc` no server counts as running.
 */
export function channelServerLive(layout: Layout, role: string): boolean {
  const status = readChannelStatus(layout, role);
  if (status === null || status.argv.length < 2) {
    return false;
  }
  let cmdline: string[];
  try {
    cmdline = readFileSync(`/proc/${status.pid}/cmdline`, "utf8").split("\0");
  } catch {
    return false;
  }
  if (cmdline.at(-1) === "") {
    cmdline.pop();
  }
  const args = status.argv.slice(2);
  const at = cmdline.length - args.length - 1;
  if (at < 1 || cmdline.slice(at + 1).some((arg, index) => arg !== args[index])) {
    return false;
  }
  const script = cmdline[at]!;
  if (script === status.argv[1]) {
    return true;
  }
  let cwd: string | null;
  try {
    cwd = readlinkSync(`/proc/${status.pid}/cwd`);
  } catch {
    cwd = null;
  }
  const recorded = resolvedFrom(null, status.argv[1]!);
  return recorded !== null && resolvedFrom(cwd, script) === recorded;
}
