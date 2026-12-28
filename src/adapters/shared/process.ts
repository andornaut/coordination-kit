// A process generation: its ID with its start time, so a reused ID reads as another process. Linux
// gives that time in clock ticks since boot and macOS in seconds since 1970.
import { readFileSync, readlinkSync } from "node:fs";

import { macDirectories, type MacProcess, macProcesses } from "./macProcess.ts";

const isMac = process.platform === "darwin";

export interface ProcessIdentity {
  readonly pid: number;
  /** The name that the process goes by. */
  readonly comm: string;
  readonly parent: number;
  readonly startTime: string;
}

/**
 * The name that a process goes by. A harness can run in Node.js or from a file that is named after
 * its version, and then only its first argument has the name.
 */
export function macName({ argv, executable }: MacProcess): string {
  const name = argv[0]?.split("/").at(-1);
  return name !== undefined && ["claude", "codex", "pi", "vibe-rs"].includes(name)
    ? name
    : executable;
}

function macIdentity(
  pid: number,
  found: MacProcess | undefined = macProcesses(pid)[0],
): ProcessIdentity | null {
  return found === undefined || found.exited
    ? null
    : { comm: macName(found), parent: found.parent, pid, startTime: found.startTime };
}

/** Linux stat fields after the final closing parenthesis (comm can contain parentheses). */
function linuxIdentity(pid: number): ProcessIdentity | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (!stat.startsWith(`${pid} (`) || end < 0) {
      return null;
    }
    const fields = stat
      .slice(end + 2)
      .trim()
      .split(/\s+/u);
    const parent = Number(fields[1]);
    const startTime = fields[19];
    if (
      !Number.isSafeInteger(parent) ||
      parent < 0 ||
      startTime === undefined ||
      !/^\d+$/u.test(startTime)
    ) {
      return null;
    }
    return { comm: stat.slice(String(pid).length + 2, end), parent, pid, startTime };
  } catch {
    return null;
  }
}

/** The process `pid`, or null when it has ended. */
export function processIdentity(pid: number): ProcessIdentity | null {
  return isMac ? macIdentity(pid) : linuxIdentity(pid);
}

/** The process `pid` and its ancestors, up to the first that cannot be read. */
export function processAncestry(pid: number): ProcessIdentity[] {
  // One run of ps gives them all.
  const table = isMac ? new Map(macProcesses().map((found) => [found.pid, found])) : null;
  const found: ProcessIdentity[] = [];
  let next = pid;
  while (next > 0 && !found.some((known) => known.pid === next)) {
    const own = table?.get(next);
    const identity = table === null ? linuxIdentity(next) : own ? macIdentity(next, own) : null;
    if (identity === null) {
      break;
    }
    found.push(identity);
    next = identity.parent;
  }
  return found;
}

/** The working directory of the process `pid`. Throws when it cannot be read. */
export function processDirectory(pid: number): string {
  if (!isMac) {
    return readlinkSync(`/proc/${pid}/cwd`);
  }
  const directory = macDirectories([pid]).get(pid);
  if (directory === undefined) {
    throw new Error(`no working directory of process ${pid}`);
  }
  return directory;
}

/**
 * Reads the working directory of the process that started this one: null once that process exited,
 * when another adopts this one, or when the directory cannot be read.
 */
export function parentDirectory(): () => string | null {
  const parent = process.ppid;
  return () => {
    try {
      const directory = processDirectory(parent);
      return process.ppid === parent ? directory : null;
    } catch {
      return null;
    }
  };
}

/** The process that shows a session to the user, as `session list` reports it. */
export interface Frontend {
  readonly conversation: string;
  readonly cwd: string;
  readonly pid: number;
  readonly startTime: string;
}

/** A frontend process without the conversation it shows: what a Pi relay's status records. */
export type FrontendProcess = Omit<Frontend, "conversation">;

/**
 * The process generation and working directory of `pid`, or null. The working directory is read
 * first, so the generation read after it owns it.
 */
export function processFrontend(pid: number): FrontendProcess | null {
  try {
    const cwd = processDirectory(pid);
    const identity = processIdentity(pid);
    return identity === null ? null : { cwd, pid, startTime: identity.startTime };
  } catch {
    return null;
  }
}
