// The problems and warnings every report lists. A problem has a stable code, its message and, when
// it concerns one, the session name, crew address or app as its subject. The problems and warnings of
// Coordination Kit's check and crew check and of Delivery Kit's check keep their own codes and add
// the file path and line they give.
import { isObject } from "./values.ts";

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
  | "checkout-path-unsupported"
  | "checkout-settings-invalid"
  | "remote-control-origin-rejected"
  | "remote-configuration-mismatch"
  | "mode-mismatch"
  | "wake-server-invalid"
  | "tmux-unavailable"
  | "pi-roam-unavailable"
  | "crew-check-unavailable"
  | "wakes-unavailable"
  | "coordination-unavailable"
  | "delivery-unavailable"
  | "wake-server-stale"
  | "session-blocked"
  | "checkout-not-reached"
  | "group-unverified"
  | "regroup-skipped"
  | "regroup-failed"
  | "runner-blocked"
  | "codex-turn-not-interrupted"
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

/** The command that applies the settings and installed kits to the session NAME. */
export const restartCommand = (name: string): string =>
  `run workspace-kit restart --session ${name}`;

/** What to do when the session NAME did not get its startup instructions. A repeat sends them once. */
export const sendInstructionsAction = (name: string): string =>
  `Run workspace-kit instructions send --session ${name}`;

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
    if (!isObject(entry)) {
      return null;
    }
    const { code, line, message, path, subject } = entry;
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
