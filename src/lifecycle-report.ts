// The report that start, stop and restart share.
import type { RunnerResult } from "./delivery-runner.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import { printReport } from "./report.ts";
import { reportedSession } from "./session-plan.ts";
import type { Json, Ports, Request } from "./types.ts";

/** What start, stop and restart did. */
export interface LifecycleReport<S extends object = object> {
  sessions: S[];
  runner: RunnerResult | null;
  wakes: Json | null;
  /** The file with the output of the detached process that does the command; see runDetached. */
  detachedOutput?: string;
  problems: Problem[];
}

/**
 * The JSON report of start, stop and restart: {schema, sessions, runner, wakes, problems, warnings}, with
 * detachedOutput when a detached process does the command. The
 * runner is null when the command left the workspace's Delivery Kit runner alone, and wakes is null
 * when stop left the wake pause alone.
 */
export function printLifecycle(
  ports: Pick<Ports, "output">,
  request: Pick<Request, "format">,
  { detachedOutput, problems, runner, sessions, wakes }: LifecycleReport,
): void {
  printReport(ports, request, {
    schema: 3,
    sessions: sessions.map((session) => reportedSession(session)),
    runner,
    wakes,
    ...(detachedOutput ? { detachedOutput } : {}),
    problems,
    warnings: [],
  });
}

/** The reason of a blocked session that has no other. */
const UNEXPLAINED = "The session could not be verified. Inspect its pane";

/** A problem for each blocked session and a blocked runner, as start and stop report them. */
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
          `${session.name}: ${session.reason ?? UNEXPLAINED}`,
          session.name,
        ),
      ),
    ...(runner?.action === "blocked"
      ? [problem("runner-blocked", `runner: ${String(runner.reason)}`)]
      : []),
  ];
}
