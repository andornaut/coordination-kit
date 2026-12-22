// The problems and warnings every report lists. A problem has a stable code, its message and, when
// it concerns one, the session name, crew address or app as its subject. The problems and warnings of
// Coordination Kit's check and crew check and of Delivery Kit's check keep their own codes and add
// the file path and line they give.

/** Workspace Kit's own stable problem codes. docs/reference/commands.md describes each. */
export type ProblemCode =
  // check
  | "settings-invalid"
  | "crew-list-unavailable"
  | "kit-missing"
  | "kit-unreadable"
  | "kit-peer-range"
  | "notify-address-unknown"
  | "coordination-check-failed"
  | "delivery-check-failed"
  // check, status, instructions
  | "working-directory-missing"
  // check, status, instructions, start
  | "checkout-path-unsupported"
  | "checkout-settings-invalid"
  // check, status
  | "remote-control-origin-rejected"
  // status, instructions
  | "remote-configuration-mismatch"
  | "mode-mismatch"
  | "wake-server-invalid"
  // status
  | "tmux-unavailable"
  | "crew-check-unavailable"
  | "wakes-unavailable"
  | "coordination-unavailable"
  | "delivery-unavailable"
  | "wake-server-stale"
  // status, instructions, start, stop
  | "session-blocked"
  | "checkout-not-reached"
  // status, start
  | "group-unverified"
  // regroup
  | "regroup-skipped"
  | "regroup-failed"
  // start, stop
  | "runner-blocked"
  // stop
  | "codex-turn-not-interrupted"
  // start
  | "session-not-created"
  | "directory-not-trusted"
  | "instructions-not-sent"
  | "codex-thread-name-failed"
  | "codex-thread-grouping-failed"
  | "codex-pane-hook-failed"
  | "wakes-not-resumed";

export interface Problem {
  /** A ProblemCode, or the code of a problem that a Coordination Kit or Delivery Kit check reports. */
  code: string;
  message: string;
  /** The session name, crew address or app the problem concerns. */
  subject?: string;
  /**
   * The file a kit's problem concerns: relative to the subject app's directory, else to the root,
   * from Coordination Kit, and absolute from Delivery Kit.
   */
  path?: string;
  /** Coordination Kit's 1-based line in `path`. */
  line?: number;
}

export function problem(code: ProblemCode, message: string, subject?: string): Problem {
  return subject === undefined ? { code, message } : { code, message, subject };
}

/** The commands that restart a session, which applies its settings and installed kits. */
export const restartCommands = (session: { crew: string; harness: string; name: string }): string =>
  `run workspace-kit stop ${session.name}, then ` +
  `workspace-kit start ${session.crew} --harness ${session.harness}`;

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/**
 * Normalise a kit's `problems` or `warnings`: a list of `{code, message, subject?, path?, line?}`.
 * Returns each entry with only those fields, or null when the list breaks that shape.
 */
export function normaliseProblems(raw: unknown): Problem[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const problems: Problem[] = [];
  for (const entry of raw as unknown[]) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return null;
    }
    const { code, line, message, path, subject } = entry as Record<string, unknown>;
    if (
      !text(code) ||
      !text(message) ||
      !(subject === undefined || text(subject)) ||
      !(path === undefined || text(path)) ||
      !(line === undefined || (Number.isSafeInteger(line) && Number(line) > 0))
    ) {
      return null;
    }
    problems.push({
      code,
      message,
      ...(subject === undefined ? {} : { subject }),
      ...(path === undefined ? {} : { path }),
      ...(line === undefined ? {} : { line: line as number }),
    });
  }
  return problems;
}
