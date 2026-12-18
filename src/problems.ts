// The problems and warnings every report lists. A problem has a stable code, its message and, when
// it concerns one, the role address or app as its subject.

/** The stable problem codes. docs/reference/commands.md describes each. */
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
  | "coordination-check-problems"
  | "delivery-check-failed"
  | "delivery-check-problems"
  // check, status, instructions
  | "working-directory-missing"
  // status, instructions
  | "remote-configuration-mismatch"
  | "wake-channel-invalid"
  | "tmux-unavailable"
  // status
  | "role-check-failed"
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
  | "codex-thread-name-failed"
  | "wakes-not-resumed";

export interface Problem {
  code: ProblemCode;
  message: string;
  /** The role address or app the problem concerns. */
  subject?: string;
}

export function problem(code: ProblemCode, message: string, subject?: string): Problem {
  return subject === undefined ? { code, message } : { code, message, subject };
}
