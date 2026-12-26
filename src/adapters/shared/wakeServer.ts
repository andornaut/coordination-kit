// The wake server's status file: `.coordination-kit/wake/NAME.server.json`, written when
// `wake serve` (Claude) or `wake stream` (Pi) finds its session and rewritten when the session's
// conversation changes. It names the session and conversation the server serves, the CLI version
// and dist digest it loaded, its launch command and, for Pi, the frontend process that started it,
// so a reader can tell whether the session runs and what code its server runs without contacting
// it.
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { SOURCE_DIGEST } from "../../core/cli/version.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { readJsonIfExists, writeJsonDurable } from "../../core/files/durable.ts";
import { isCanonicalUuid, sha256Hex } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { type Frontend, type FrontendProcess, processIdentity } from "./process.ts";
import { wakeServerPath } from "./wakeFile.ts";

export interface WakeServerStatus {
  readonly schema: 4;
  readonly session: string;
  readonly address: string;
  /** The session's conversation when the server last read the registry. */
  readonly conversation: string;
  readonly version: string;
  readonly distSha256: string;
  readonly pid: number;
  readonly startedAt: string;
  /** The server's own argv: the executable, then its arguments. */
  readonly argv: readonly string[];
  /** Present when the server replaces itself with a newly installed CLI. */
  readonly replaces?: true;
  /** Present for a Pi session's server: the Pi process that started it. */
  readonly frontend?: FrontendProcess;
}

function isFrontend(value: unknown): value is FrontendProcess {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.pid) &&
    (value.pid as number) > 0 &&
    typeof value.startTime === "string" &&
    /^\d+$/u.test(value.startTime) &&
    typeof value.cwd === "string" &&
    isAbsolute(value.cwd)
  );
}

/** Write the status atomically; a failure never stops the channel. */
export function writeWakeServerStatus(layout: Layout, status: WakeServerStatus): boolean {
  try {
    const path = wakeServerPath(layout, status.session);
    mkdirSync(dirname(path), { mode: 0o700, recursive: true });
    writeJsonDurable(path, status);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `path` is missing below a directory that exists, false when its entry exists, or null
 * when a dangling symlink or another lookup failure leaves that uncertain.
 */
function confirmedAbsent(path: string, original = path): boolean | null {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return null;
    }
    const parent = dirname(path);
    return parent === path ? null : confirmedAbsent(parent, original);
  }
  if (path === original) {
    return false;
  }
  try {
    return statSync(path).isDirectory() ? true : null;
  } catch {
    return null;
  }
}

/** The recorded status, or a sentinel when it is absent or cannot be read. */
function readStatus(layout: Layout, session: string): WakeServerStatus | "absent" | "unknown" {
  const path = wakeServerPath(layout, session);
  let value: unknown;
  try {
    value = readJsonIfExists(path);
  } catch {
    return "unknown";
  }
  if (value === undefined) {
    return confirmedAbsent(path) === true ? "absent" : "unknown";
  }
  if (
    !isRecord(value) ||
    value.schema !== 4 ||
    value.session !== session ||
    typeof value.address !== "string" ||
    !isCanonicalUuid(value.conversation) ||
    typeof value.version !== "string" ||
    typeof value.distSha256 !== "string" ||
    !Number.isSafeInteger(value.pid) ||
    typeof value.startedAt !== "string" ||
    !Array.isArray(value.argv) ||
    !value.argv.every((item) => typeof item === "string") ||
    (value.frontend !== undefined && !isFrontend(value.frontend))
  ) {
    return "unknown";
  }
  return value as unknown as WakeServerStatus;
}

/** The recorded status, or null when it is absent, unreadable or malformed. */
export function readWakeServerStatus(layout: Layout, session: string): WakeServerStatus | null {
  const status = readStatus(layout, session);
  return typeof status === "string" ? null : status;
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
 * Whether the session's wake server runs code other than the package now installed where it
 * started: the version in the package.json beside its `dist/cli.js`, or that file's digest,
 * differs from the version and digest the server recorded. A server whose installed package
 * cannot be read is not called stale, nor is one that replaces itself during the changeover: the
 * new process announces a wake written meanwhile.
 */
export function wakeServerStale(layout: Layout, session: string, now: number): boolean {
  const status = readWakeServerStatus(layout, session);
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
 * Whether the session's wake server still runs: true when the recorded PID is alive and is still
 * that server, its command line ending with the recorded script and arguments; false when the
 * status or process is absent, or the process runs another command; null when the status or its
 * `/proc` entries cannot be read. A reused PID runs another command. Linux only: without `/proc`
 * no server counts as running.
 */
export function wakeServerLive(layout: Layout, session: string): boolean | null {
  const status = readStatus(layout, session);
  if (status === "absent") {
    return false;
  }
  if (status === "unknown" || status.pid <= 0 || status.argv.length < 2) {
    return null;
  }
  let cmdline: string[];
  try {
    cmdline = readFileSync(`/proc/${status.pid}/cmdline`, "utf8").split("\0");
  } catch (error) {
    // ENOENT also keeps the documented limitation of a host without `/proc`: no server runs.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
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
  let cwd: string;
  try {
    cwd = readlinkSync(`/proc/${status.pid}/cwd`);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
  const recorded = resolvedFrom(null, status.argv[1]!);
  return recorded !== null && resolvedFrom(cwd, script) === recorded;
}

/**
 * The frontend of the session's server while both run and the server serves `conversation`, as
 * `session list` shows it; else null.
 */
export function liveFrontend(
  layout: Layout,
  session: string,
  conversation: string,
): Frontend | null {
  const status = readWakeServerStatus(layout, session);
  const frontend = status?.frontend;
  if (
    frontend === undefined ||
    status!.conversation !== conversation ||
    processIdentity(frontend.pid)?.startTime !== frontend.startTime ||
    wakeServerLive(layout, session) !== true
  ) {
    return null;
  }
  return { conversation, cwd: frontend.cwd, pid: frontend.pid, startTime: frontend.startTime };
}
