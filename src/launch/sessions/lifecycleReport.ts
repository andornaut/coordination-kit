// The report that start, stop and restart share.
import { type SessionIdentity, sessionLabel } from "../../core/address.ts";
import type { Json } from "../../core/validate.ts";
import type { LeadChange } from "../coordination.ts";
import type { RunnerResult } from "../delivery/deliveryRunner.ts";
import { type Problem, problem, type ProblemCode } from "../problems.ts";
import { type Report, reported } from "../report.ts";
import { reportedSession } from "./plan.ts";

/** What start, stop and restart did. */
export interface LifecycleReport<S extends { state?: string } = { state?: string }> {
  sessions: S[];
  runner: RunnerResult | null;
  wakes: Json | null;
  /** The leads after a start with --lead, or after a stop of archived leads. */
  leads?: readonly LeadChange[];
  /**
   * The output file of the detached process that does the command or a regroup; see runDetached.
   */
  detachedOutput?: string;
  problems: Problem[];
  warnings?: Problem[];
}

/**
 * What start, stop and restart print. `runner` is null when the command left the root's Delivery
 * Kit runner alone, and `wakes` when it left the wake pause alone.
 */
export function lifecycleReport({
  detachedOutput,
  leads,
  problems,
  runner,
  sessions,
  wakes,
  warnings = [],
}: LifecycleReport): Report {
  return reported(6, {
    sessions: sessions.map((session) => reportedSession(session)),
    runner,
    wakes,
    ...(leads ? { leads } : {}),
    ...(detachedOutput ? { detachedOutput } : {}),
    problems,
    warnings,
  });
}

/** The reason of a blocked session that has no other. */
const UNEXPLAINED = "The session could not be verified. Inspect its pane";

/** A problem for each blocked session and for a blocked runner. */
export function blockedProblems(
  sessions: (SessionIdentity & {
    state?: string | undefined;
    reason?: string | undefined;
    problemCode?: ProblemCode | undefined;
  })[],
  runner: RunnerResult | null,
): Problem[] {
  return [
    ...sessions
      .filter((session) => session.state === "blocked")
      .map((session) =>
        problem(
          session.problemCode ?? "session-blocked",
          session.reason ?? UNEXPLAINED,
          sessionLabel(session),
        ),
      ),
    ...(runner?.action === "blocked"
      ? [problem("runner-blocked", String(runner.reason), "runner")]
      : []),
  ];
}
