// Vibe's native hook supplies the conversation ID. Linux ancestry ties its evidence to later
// shell commands without reading transcripts, process arguments or process environments.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { type Layout, roleAddresses } from "../../core/configuration/layout.ts";
import { writeJsonDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { workingDirectory } from "../../registry/roleDirectory.ts";
import { type Frontend, type ProcessIdentity, processIdentity } from "../shared/process.ts";

export class VibeHookError extends Error {
  readonly code: "caller-bound" | "caller-unbound";

  constructor(code: "caller-bound" | "caller-unbound") {
    super(code);
    this.code = code;
  }
}

/** The nearest live Vibe TUI ancestor of this CLI invocation. */
export function vibeAncestor(): ProcessIdentity | null {
  let pid = process.ppid;
  const seen = new Set<number>();
  while (pid > 0 && !seen.has(pid)) {
    seen.add(pid);
    const identity = processIdentity(pid);
    if (identity === null) {
      return null;
    }
    if (identity.comm === "vibe-rs") {
      return identity;
    }
    pid = identity.parent;
  }
  return null;
}

interface VibeMarker extends Frontend {
  readonly schema: 2;
  readonly address: string;
  readonly active: boolean;
}

function markerDirectory(layout: Layout): string {
  return join(layout.varDir, "vibe-sessions");
}

function checkout(layout: Layout, address: string): string | null {
  try {
    return roleAddresses(layout.config).includes(address)
      ? realpathSync(workingDirectory(realpathSync(layout.root), layout.config, address))
      : null;
  } catch {
    return null;
  }
}

function inside(cwd: string, path: string): boolean {
  const part = relative(cwd, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}

/** Read a frontend's cwd, checking process identity again after the read. */
function liveCwd(identity: ProcessIdentity): string | null {
  try {
    const actual = readlinkSync(`/proc/${identity.pid}/cwd`);
    const current = processIdentity(identity.pid);
    return current?.comm === "vibe-rs" && current.startTime === identity.startTime ? actual : null;
  } catch {
    return null;
  }
}

function markerDirectoryExists(layout: Layout): boolean {
  return (
    lstatSync(layout.varDir, { throwIfNoEntry: false })?.isDirectory() === true &&
    lstatSync(markerDirectory(layout), { throwIfNoEntry: false })?.isDirectory() === true
  );
}

/** The JSON of the marker file `name`, or null unless it is a small regular file. */
function markerJson(layout: Layout, name: string): unknown {
  const fd = openSync(
    join(markerDirectory(layout), name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    return !stat.isFile() || stat.size > 8192 ? null : JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

/** Read the marker for this process generation, including an inactive predecessor. */
function readMarker(layout: Layout, identity: ProcessIdentity): VibeMarker | null {
  try {
    if (!markerDirectoryExists(layout)) {
      return null;
    }
    const value = markerJson(layout, `${identity.pid}.json`);
    if (
      !isRecord(value) ||
      value.schema !== 2 ||
      value.pid !== identity.pid ||
      value.startTime !== identity.startTime ||
      !isCanonicalUuid(value.conversation) ||
      typeof value.address !== "string" ||
      typeof value.cwd !== "string" ||
      typeof value.active !== "boolean" ||
      !isAbsolute(value.cwd) ||
      checkout(layout, value.address) !== value.cwd
    ) {
      return null;
    }
    return {
      active: value.active,
      address: value.address,
      conversation: value.conversation,
      cwd: value.cwd,
      pid: identity.pid,
      schema: 2,
      startTime: identity.startTime,
    };
  } catch {
    return null;
  }
}

function liveMarker(layout: Layout, identity: ProcessIdentity): VibeMarker | null {
  const marker = readMarker(layout, identity);
  const cwd = liveCwd(identity);
  return marker?.active === true && cwd !== null && inside(marker.cwd, cwd) ? marker : null;
}

/** Later shell calls must run in the registered checkout, including its subdirectories. */
export function vibeSession(layout: Layout, identity: ProcessIdentity): VibeMarker | null {
  const marker = liveMarker(layout, identity);
  try {
    return marker !== null &&
      inside(marker.cwd, realpathSync(process.cwd())) &&
      uniqueLiveMarker(layout, marker)
      ? marker
      : null;
  } catch {
    return null;
  }
}

/** All live active markers for a native UUID, or null if the inventory cannot be read. */
function liveMarkers(layout: Layout, conversation: string): VibeMarker[] | null {
  try {
    if (!markerDirectoryExists(layout)) {
      return null;
    }
    const matches: VibeMarker[] = [];
    for (const name of readdirSync(markerDirectory(layout))) {
      const match = /^([1-9]\d*)\.json$/u.exec(name);
      if (match === null) {
        continue;
      }
      const identity = processIdentity(Number(match[1]));
      if (identity?.comm !== "vibe-rs") {
        continue;
      }
      const marker = liveMarker(layout, identity);
      if (marker?.conversation === conversation) {
        matches.push(marker);
      }
    }
    return matches;
  } catch {
    return null;
  }
}

/** Exactly one live active marker for the role's registered conversation. */
export function vibeSessionView(
  layout: Layout,
  address: string,
  conversation: string,
): Frontend | null {
  const matches = liveMarkers(layout, conversation);
  const match = matches?.[0];
  return matches?.length === 1 && match?.address === address
    ? { conversation, cwd: match.cwd, pid: match.pid, startTime: match.startTime }
    : null;
}

/** Match the same process generation through the shared uniqueness check. */
function uniqueLiveMarker(layout: Layout, marker: VibeMarker): boolean {
  const view = vibeSessionView(layout, marker.address, marker.conversation);
  return view?.pid === marker.pid && view.startTime === marker.startTime;
}

function writeMarker(layout: Layout, marker: VibeMarker): void {
  writeJsonDurable(join(markerDirectory(layout), `${marker.pid}.json`), marker);
}

const MARKER_LOCK = "vibe-sessions.lock";

/**
 * Run `body` under the lock of the hooks, with a function that gives each marker of the role
 * `from` the role `to`, each file replaced whole. Without a marker directory there is nothing to
 * lock or to rename.
 */
export function withVibeMarkers<T>(
  layout: Layout,
  body: (rename: (from: string, to: string) => void) => T,
): T {
  if (!markerDirectoryExists(layout)) {
    return body(() => undefined);
  }
  return withLock(join(layout.varDir, MARKER_LOCK), () =>
    body((from, to) => {
      for (const name of readdirSync(markerDirectory(layout))) {
        if (!/^[1-9]\d*\.json$/u.test(name)) {
          continue;
        }
        let value: unknown;
        try {
          value = markerJson(layout, name);
        } catch {
          continue;
        }
        if (isRecord(value) && value.address === from) {
          writeJsonDurable(join(markerDirectory(layout), name), { ...value, address: to });
        }
      }
    }),
  );
}

/** Serialize asynchronous start/end hooks so a stale end cannot overwrite a newer start. */
function withHook<T>(layout: Layout, run: (identity: ProcessIdentity) => T): T {
  const identity = vibeAncestor();
  if (identity === null) {
    throw new VibeHookError("caller-unbound");
  }
  if (lstatSync(layout.varDir, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(layout.varDir, { mode: 0o700, recursive: true });
  }
  if (!lstatSync(layout.varDir).isDirectory()) {
    throw new VibeHookError("caller-unbound");
  }
  if (lstatSync(markerDirectory(layout), { throwIfNoEntry: false }) === undefined) {
    mkdirSync(markerDirectory(layout), { mode: 0o700, recursive: true });
  }
  if (!markerDirectoryExists(layout)) {
    throw new VibeHookError("caller-unbound");
  }
  return withLock(join(layout.varDir, MARKER_LOCK), () => run(identity));
}

/** Invalidate the predecessor before validating a new main startup. Keep it for clear recovery. */
export function withVibeStart<T>(
  layout: Layout,
  address: string,
  raw: unknown,
  joinSession: (marker: VibeMarker, previous: VibeMarker | null, source: string) => Promise<T>,
): Promise<T> {
  return withHook(layout, async (identity) => {
    // Child session hooks carry a parent ID and cannot retire the main session marker.
    if (isRecord(raw) && raw.parent_session_id != null) {
      throw new VibeHookError("caller-unbound");
    }
    const previous = readMarker(layout, identity);
    if (previous !== null && previous.address !== address) {
      throw new VibeHookError("caller-bound");
    }
    if (previous !== null) {
      writeMarker(layout, { ...previous, active: false });
    }
    const cwd = checkout(layout, address);
    if (
      cwd === null ||
      !isRecord(raw) ||
      raw.hook_event_name !== "session_start" ||
      raw.parent_session_id !== null ||
      !isCanonicalUuid(raw.session_id) ||
      raw.cwd !== cwd ||
      (raw.source !== "startup" && raw.source !== "resume" && raw.source !== "clear") ||
      liveCwd(identity) !== cwd ||
      !inside(cwd, realpathSync(process.cwd()))
    ) {
      throw new VibeHookError("caller-unbound");
    }
    const marker: VibeMarker = {
      active: true,
      address,
      conversation: raw.session_id,
      cwd,
      pid: identity.pid,
      schema: 2,
      startTime: identity.startTime,
    };
    if (liveMarkers(layout, marker.conversation)?.length !== 0) {
      throw new VibeHookError("caller-unbound");
    }
    const predecessor =
      previous !== null && liveMarkers(layout, previous.conversation)?.length === 0
        ? previous
        : null;
    // Only a successful join can publish a marker or become a clear predecessor.
    const result = await joinSession(marker, predecessor, raw.source);
    writeMarker(layout, marker);
    return result;
  });
}

/** A delayed end hook only retires the matching conversation in this process generation. */
export function vibeSessionEnd(layout: Layout, address: string, raw: unknown) {
  return withHook(layout, (identity) => {
    if (
      !isRecord(raw) ||
      raw.hook_event_name !== "session_end" ||
      raw.parent_session_id !== null ||
      !isCanonicalUuid(raw.session_id)
    ) {
      throw new VibeHookError("caller-unbound");
    }
    const marker = readMarker(layout, identity);
    if (marker !== null && marker.address !== address) {
      throw new VibeHookError("caller-bound");
    }
    const retired = marker?.active === true && marker.conversation === raw.session_id;
    if (retired) {
      writeMarker(layout, { ...marker, active: false });
    }
    return { address, conversation: raw.session_id, retired, schema: 2 as const };
  });
}
