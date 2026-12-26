// The report that start, stop and restart share.
import { EXIT_OK, EXIT_PROBLEMS } from "../commandLine.ts";
import type { LeadChange } from "../coordinationCli.ts";
import type { RunnerResult } from "../delivery/deliveryRunner.ts";
import { type Problem, problem, type ProblemCode } from "../problems.ts";
import { printReport } from "../report.ts";
import { reportedSession } from "./plan.ts";
import type { Json, Ports, Request } from "../types.ts";

/** What start, stop and restart did. */
export interface LifecycleReport<S extends { state?: string } = { state?: string }> {
  sessions: S[];
  runner: RunnerResult | null;
  wakes: Json | null;
  /** The output file of the detached process that does the command or a regroup; see runDetached. */
  detachedOutput?: string;
  /** The crews whose lead `start --lead` set. */
  leads?: LeadChange[];
  problems: Problem[];
}

/**
 * Print the report of start, stop or restart and return the exit code. In it, `runner` is null when the
 * command left the workspace's Delivery Kit runner alone, and `wakes` when it left the wake pause alone.
 */
export function printLifecycle(
  ports: Pick<Ports, "errorOutput" | "output">,
  request: Pick<Request, "format">,
  { detachedOutput, leads, problems, runner, sessions, wakes }: LifecycleReport,
): number {
  printReport(ports, request, "cause", {
    schema: 5,
    sessions: sessions.map((session) => reportedSession(session)),
    ...(leads ? { leads } : {}),
    runner,
    wakes,
    ...(detachedOutput ? { detachedOutput } : {}),
    problems,
    warnings: [],
  });
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}

/** The reason of a blocked session that has no other. */
const UNEXPLAINED = "The session could not be verified. Inspect its pane";

/** A problem for each blocked session and for a blocked runner. */
export function blockedProblems(
  sessions: {
    name: string;
    state?: string | undefined;
    reason?: string | undefined;
    problemCode?: ProblemCode | undefined;
  }[],
  runner: RunnerResult | null,
): Problem[] {
  return [
    ...sessions
      .filter((session) => session.state === "blocked")
      .map((session) =>
        problem(
          session.problemCode ?? "session-blocked",
          session.reason ?? UNEXPLAINED,
          session.name,
        ),
      ),
    ...(runner?.action === "blocked"
      ? [problem("runner-blocked", String(runner.reason), "runner")]
      : []),
  ];
}
