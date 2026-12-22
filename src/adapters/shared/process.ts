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

/** The working directory of the process generation `identity`, or null when it no longer runs. */
export function processCwd(identity: Pick<ProcessIdentity, "pid" | "startTime">): string | null {
  try {
    const cwd = readlinkSync(`/proc/${identity.pid}/cwd`);
    return processIdentity(identity.pid)?.startTime === identity.startTime ? cwd : null;
  } catch {
    return null;
  }
}
