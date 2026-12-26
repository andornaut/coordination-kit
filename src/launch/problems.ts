// The problems and warnings that every report lists. Those of Coordination Kit's check and crew check and
// of Delivery Kit's check keep their own codes, and the file path and line that they give.
import { isObject, isText } from "./values.ts";

/** Workspace Kit's own stable problem codes. docs/reference/commands.md describes each. */
export type ProblemCode =
  | "config-invalid"
  | "crew-list-unavailable"
  | "kit-missing"
  | "kit-unreadable"
  | "kit-unsupported"
  | "notify-address-unknown"
  | "coordination-check-failed"
  | "delivery-check-failed"
  | "working-directory-missing"
  | "working-directory-unsupported"
  | "claude-settings-invalid"
  | "remote-control-origin-rejected"
  | "settings-not-applied"
  | "wake-server-invalid"
  | "tmux-unavailable"
  | "pi-roam-unavailable"
  | "crew-check-unavailable"
  | "wakes-unavailable"
  | "work-unavailable"
  | "coordination-unavailable"
  | "delivery-unavailable"
  | "wake-server-stale"
  | "session-blocked"
  | "working-directory-not-reached"
  | "group-unverified"
  | "regroup-skipped"
  | "regroup-failed"
  | "runner-blocked"
  | "codex-turn-not-interrupted"
  | "session-not-created"
  | "lead-not-changed"
  | "directory-not-trusted"
  | "instructions-not-sent"
  | "codex-thread-name-failed"
  | "codex-pane-hook-failed"
  | "wakes-not-resumed";

export interface Problem {
  /** A ProblemCode, or the code of a problem that a Coordination Kit or Delivery Kit check reports. */
  code: string;
  message: string;
  /**
   * The most specific thing to fix: a session name, crew address, app, kit or file. Workspace Kit always
   * gives it.
   */
  subject?: string;
  /**
   * The file a kit's problem concerns: relative to the subject app's directory, else to the root,
   * from Coordination Kit, and absolute from Delivery Kit.
   */
  path?: string;
  /** Coordination Kit's 1-based line in `path`. */
  line?: number;
}

export const problem = (code: ProblemCode, message: string, subject: string): Problem => ({
  code,
  message,
  subject,
});

/** An error whose problem has a code of its own, instead of the reporting command's general one. */
export class ProblemError extends Error {
  readonly problemCode: ProblemCode | undefined;

  constructor(message: string, problemCode: ProblemCode | undefined) {
    super(message);
    this.problemCode = problemCode;
  }
}

/** The problem code that ERROR has of its own. */
export const problemCodeOf = (error: unknown): ProblemCode | undefined =>
  error instanceof ProblemError ? error.problemCode : undefined;

/** The command that applies the settings and installed kits to the session NAME. */
export const restartCommand = (name: string): string => `workspace-kit restart --session ${name}`;

/** The command that starts the session NAME, or goes on with its start. */
export const startCommand = (name: string): string => `workspace-kit start --session ${name}`;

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
    if (!isObject(entry)) {
      return null;
    }
    const { code, line, message, path, subject } = entry;
    if (
      !isText(code) ||
      !isText(message) ||
      !(subject === undefined || isText(subject)) ||
      !(path === undefined || isText(path)) ||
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
