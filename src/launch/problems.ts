// The problems and warnings that every report lists. Those of the session check and of Delivery
// Kit's check keep their own codes, and the file path and line that they give.
import { sessionArgs, type SessionIdentity } from "../core/address.ts";
import { isRecord, isText } from "../core/validate.ts";

/** The stable problem codes of this layer. docs/reference/commands.md describes each. */
export type ProblemCode =
  | "config-invalid"
  | "kit-missing"
  | "kit-unreadable"
  | "kit-unsupported"
  | "notify-address-unknown"
  | "delivery-check-failed"
  | "working-directory-missing"
  | "working-directory-unsupported"
  | "claude-settings-invalid"
  | "remote-control-origin-rejected"
  | "settings-not-applied"
  | "connector-invalid"
  | "tmux-unavailable"
  | "harness-unavailable"
  | "pi-roam-plugin-different"
  | "pi-roam-unavailable"
  | "harness-not-updated"
  | "pi-roam-defaults-not-set"
  | "pi-roam-project-not-changed"
  | "delivery-unavailable"
  | "session-archived"
  | "session-blocked"
  | "working-directory-not-reached"
  | "group-unverified"
  | "regroup-skipped"
  | "regroup-failed"
  | "runner-blocked"
  | "codex-turn-not-interrupted"
  | "session-not-created"
  | "session-not-removed"
  | "task-not-sent"
  | "work-not-assigned"
  | "work-not-synced"
  | "session-not-connected"
  | "session-not-woken"
  | "lead-not-changed"
  | "directory-not-trusted"
  | "instructions-not-sent"
  | "codex-thread-name-failed"
  | "conversation-missing"
  | "conversation-not-archived"
  | "codex-pane-hook-failed"
  | "wakes-not-resumed";

export interface Problem {
  /** A ProblemCode, or the code of a problem that the session check or Delivery Kit reports. */
  code: string;
  message: string;
  /**
   * The most specific thing to fix: a session, address, project, kit or file. The
   * problems of this layer always have it.
   */
  subject?: string;
  /**
   * The absolute path of the file that a problem of Delivery Kit concerns.
   */
  path?: string;
  /** The 1-based line in `path`. */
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

/** The command that applies the settings and installed kits to SESSION. */
export const restartCommand = (session: SessionIdentity): string =>
  `session restart ${sessionArgs(session)}`;

/** The command that a conversation runs to become the session at the address of SESSION. */
export const joinCommand = ({ address }: SessionIdentity): string => `session join ${address}`;

/** The command that starts SESSION, or goes on with its start. */
export const startCommand = (session: SessionIdentity): string =>
  `session start ${sessionArgs(session)}`;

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
    if (!isRecord(entry)) {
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
