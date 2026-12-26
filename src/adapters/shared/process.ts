// A Linux process generation: its ID with the start time `/proc/PID/stat` gives it, in clock ticks
// since boot, so a reused ID reads as another process.
import { readFileSync, readlinkSync } from "node:fs";

export interface ProcessIdentity {
  readonly pid: number;
  readonly comm: string;
  readonly parent: number;
  readonly startTime: string;
}

/** Linux stat fields after the final closing parenthesis (comm can contain parentheses). */
export function processIdentity(pid: number): ProcessIdentity | null {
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

/**
 * Reads the working directory of the process that started this one: null once that process exited,
 * when another adopts this one, or when the directory cannot be read.
 */
export function parentDirectory(): () => string | null {
  const parent = process.ppid;
  return () => {
    try {
      const directory = readlinkSync(`/proc/${parent}/cwd`);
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
    const cwd = readlinkSync(`/proc/${pid}/cwd`);
    const identity = processIdentity(pid);
    return identity === null ? null : { cwd, pid, startTime: identity.startTime };
  } catch {
    return null;
  }
}
