// The problems and warnings every report lists. A problem has a stable code, its message and, when
// it concerns one, the role address or app as its subject. Coordination Kit's check and role check
// problems and warnings keep their own codes and add the file path and line they give.

/** Workspace Kit's own stable problem codes. docs/reference/commands.md describes each. */
export type ProblemCode =
  // check
  | "settings-invalid"
  | "role-list-unavailable"
  | "kit-missing"
  | "kit-unreadable"
  | "kit-peer-range"
  | "session-name-collision"
  | "notify-address-unknown"
  | "coordination-check-failed"
  | "delivery-check-failed"
  | "delivery-check-problems"
  // check, status, instructions
  | "working-directory-missing"
  // status, instructions
  | "remote-configuration-mismatch"
  | "wake-channel-invalid"
  | "tmux-unavailable"
  // status
  | "role-check-unavailable"
  | "wakes-unavailable"
  | "coordination-unavailable"
  | "delivery-unavailable"
  | "wake-channel-stale"
  // status, instructions, start, stop
  | "session-blocked"
  // start, stop
  | "runner-blocked"
  // start
  | "skills-layout-invalid"
  | "skills-install-failed"
  | "codex-thread-name-failed"
  | "wakes-not-resumed";

export interface Problem {
  /** A ProblemCode, or Coordination Kit's code for a problem its check or role check reports. */
  code: string;
  message: string;
  /** The role address or app the problem concerns. */
  subject?: string;
  /** Coordination Kit's file path, relative to the subject app's directory, else to the root. */
  path?: string;
  /** Coordination Kit's 1-based line in `path`. */
  line?: number;
}

export function problem(code: ProblemCode, message: string, subject?: string): Problem {
  return subject === undefined ? { code, message } : { code, message, subject };
}
