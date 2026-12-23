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

import { crewKeys, type Layout } from "../../core/configuration/layout.ts";
import { writeJsonDurable } from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { crewWorkingDirectory } from "../../registry/crewDirectory.ts";
import { type Frontend, type ProcessIdentity, processIdentity } from "../shared/process.ts";

export class MistralHookError extends Error {
  readonly code: "caller-bound" | "caller-unbound";

  constructor(code: "caller-bound" | "caller-unbound") {
    super(code);
    this.code = code;
  }
}

/** The nearest live Vibe TUI ancestor of this CLI invocation. */
export function mistralAncestor(): ProcessIdentity | null {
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

interface MistralMarker extends Frontend {
  readonly schema: 1;
  readonly crew: string;
  readonly active: boolean;
}

function markerDirectory(layout: Layout): string {
  return join(layout.varDir, "mistral-sessions");
}

function checkout(layout: Layout, crew: string): string | null {
  try {
    return crewKeys(layout.config).includes(crew)
      ? realpathSync(crewWorkingDirectory(realpathSync(layout.root), layout.config, crew))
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
function readMarker(layout: Layout, identity: ProcessIdentity): MistralMarker | null {
  try {
    if (!markerDirectoryExists(layout)) {
      return null;
    }
    const value = markerJson(layout, `${identity.pid}.json`);
    if (
      !isRecord(value) ||
      value.schema !== 1 ||
      value.pid !== identity.pid ||
      value.startTime !== identity.startTime ||
      !isCanonicalUuid(value.conversation) ||
      typeof value.crew !== "string" ||
      typeof value.cwd !== "string" ||
      typeof value.active !== "boolean" ||
      !isAbsolute(value.cwd) ||
      checkout(layout, value.crew) !== value.cwd
    ) {
      return null;
    }
    return {
      active: value.active,
      conversation: value.conversation,
      crew: value.crew,
      cwd: value.cwd,
      pid: identity.pid,
      schema: 1,
      startTime: identity.startTime,
    };
  } catch {
    return null;
  }
}

function liveMarker(layout: Layout, identity: ProcessIdentity): MistralMarker | null {
  const marker = readMarker(layout, identity);
  const cwd = liveCwd(identity);
  return marker?.active === true && cwd !== null && inside(marker.cwd, cwd) ? marker : null;
}

/** Later shell calls must run in the registered checkout, including its subdirectories. */
export function mistralSession(layout: Layout, identity: ProcessIdentity): MistralMarker | null {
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
function liveMarkers(layout: Layout, conversation: string): MistralMarker[] | null {
  try {
    if (!markerDirectoryExists(layout)) {
      return null;
    }
    const matches: MistralMarker[] = [];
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

/** Exactly one live active marker for the crew's registered conversation (including a target). */
export function mistralSessionView(
  layout: Layout,
  crew: string,
  conversation: string,
): Frontend | null {
  const matches = liveMarkers(layout, conversation);
  const match = matches?.[0];
  return matches?.length === 1 && match?.crew === crew
    ? { conversation, cwd: match.cwd, pid: match.pid, startTime: match.startTime }
    : null;
}

/** Match the same process generation through the shared uniqueness check. */
function uniqueLiveMarker(layout: Layout, marker: MistralMarker): boolean {
  const view = mistralSessionView(layout, marker.crew, marker.conversation);
  return view?.pid === marker.pid && view.startTime === marker.startTime;
}

function writeMarker(layout: Layout, marker: MistralMarker): void {
  writeJsonDurable(join(markerDirectory(layout), `${marker.pid}.json`), marker);
}

const MARKER_LOCK = "mistral-sessions.lock";

/**
 * Run `body` under the lock of the hooks, with a function that gives each marker of the crew
 * `from` the crew `to`, each file replaced whole. Without a marker directory there is nothing to
 * lock or to rename.
 */
export function withMistralMarkers<T>(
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
        if (isRecord(value) && value.crew === from) {
          writeJsonDurable(join(markerDirectory(layout), name), { ...value, crew: to });
        }
      }
    }),
  );
}

/** Serialize asynchronous start/end hooks so a stale end cannot overwrite a newer start. */
function withHook<T>(layout: Layout, run: (identity: ProcessIdentity) => T): T {
  const identity = mistralAncestor();
  if (identity === null) {
    throw new MistralHookError("caller-unbound");
  }
  if (lstatSync(layout.varDir, { throwIfNoEntry: false }) === undefined) {
    mkdirSync(layout.varDir, { mode: 0o700, recursive: true });
  }
  if (!lstatSync(layout.varDir).isDirectory()) {
    throw new MistralHookError("caller-unbound");
  }
  if (lstatSync(markerDirectory(layout), { throwIfNoEntry: false }) === undefined) {
    mkdirSync(markerDirectory(layout), { mode: 0o700, recursive: true });
  }
  if (!markerDirectoryExists(layout)) {
    throw new MistralHookError("caller-unbound");
  }
  return withLock(join(layout.varDir, MARKER_LOCK), () => run(identity));
}

/** Invalidate the predecessor before validating a new main startup. Keep it for clear recovery. */
export function withMistralStart<T>(
  layout: Layout,
  crew: string,
  raw: unknown,
  joinCrew: (marker: MistralMarker, previous: MistralMarker | null, source: string) => Promise<T>,
): Promise<T> {
  return withHook(layout, async (identity) => {
    // Child session hooks carry a parent ID and cannot retire the main session marker.
    if (isRecord(raw) && raw.parent_session_id != null) {
      throw new MistralHookError("caller-unbound");
    }
    const previous = readMarker(layout, identity);
    if (previous !== null && previous.crew !== crew) {
      throw new MistralHookError("caller-bound");
    }
    if (previous !== null) {
      writeMarker(layout, { ...previous, active: false });
    }
    const cwd = checkout(layout, crew);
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
      throw new MistralHookError("caller-unbound");
    }
    const marker: MistralMarker = {
      active: true,
      conversation: raw.session_id,
      crew,
      cwd,
      pid: identity.pid,
      schema: 1,
      startTime: identity.startTime,
    };
    if (liveMarkers(layout, marker.conversation)?.length !== 0) {
      throw new MistralHookError("caller-unbound");
    }
    const predecessor =
      previous !== null && liveMarkers(layout, previous.conversation)?.length === 0
        ? previous
        : null;
    // Only a successful join can publish a marker or become a clear predecessor.
    const result = await joinCrew(marker, predecessor, raw.source);
    writeMarker(layout, marker);
    return result;
  });
}

/** A delayed end hook only retires the matching conversation in this process generation. */
export function mistralSessionEnd(layout: Layout, crew: string, raw: unknown) {
  return withHook(layout, (identity) => {
    if (
      !isRecord(raw) ||
      raw.hook_event_name !== "session_end" ||
      raw.parent_session_id !== null ||
      !isCanonicalUuid(raw.session_id)
    ) {
      throw new MistralHookError("caller-unbound");
    }
    const marker = readMarker(layout, identity);
    if (marker !== null && marker.crew !== crew) {
      throw new MistralHookError("caller-bound");
    }
    const retired = marker?.active === true && marker.conversation === raw.session_id;
    if (retired) {
      writeMarker(layout, { ...marker, active: false });
    }
    return { conversation: raw.session_id, crew, retired, schema: 1 as const };
  });
}
