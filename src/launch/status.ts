// `workspace-kit status`: what the sessions, wakes, coordination, delivery and work of the workspace are now.
import { type AppWork, readWork, WORK_INSTRUCTIONS } from "./appWork.ts";
import { remoteOriginProblems } from "./claude/launch.ts";
import { EXIT_OK, EXIT_PROBLEMS } from "./commandLine.ts";
import {
  countCoordination,
  crewCheck,
  readCoordinationStore,
  readWorkList,
  selectedCrews,
  selectedSessions,
  staleServerProblems,
} from "./coordinationCli.ts";
import { deliveryDiagnostics, deliverySources } from "./delivery/deliveryRunner.ts";
import { namePrompt } from "./panes/prompt.ts";
import { type Problem, problem } from "./problems.ts";
import { attachLine, printReport } from "./report.ts";
import { requestContext, type SessionContext } from "./sessions/context.ts";
import { inspectGroup, readLastRegroup, unverifiedGroupProblems } from "./sessions/grouping.ts";
import { sessionProblems } from "./sessions/launch.ts";
import { inspectPanes, observeSessions } from "./sessions/observation.ts";
import { isStopped, reportedSession } from "./sessions/plan.ts";
import { workspaceCommand } from "./panes/shellQuote.ts";
import type { CrewCheckReport, Pane, Ports, ProcessInfo, Request, Session } from "./types.ts";
import { errorMessage } from "./values.ts";

/** Run a parsed `status`. It exits 1 when it could not read a source. */
export async function runStatus(ports: Ports, request: Request): Promise<number> {
  const { output = console.log } = ports;
  const json = request.format === "json";
  if (request.instructions) {
    const instructions = WORK_INSTRUCTIONS.join("\n");
    output(json ? JSON.stringify({ schema: 1, instructions }) : instructions);
    return EXIT_OK;
  }
  const context = requestContext(ports, request);
  const report = await statusReport(context, request);
  printReport(ports, request, "answer", report);
  if (!json) {
    const command = workspaceCommand(context.crewList.root, "status --instructions");
    output(`For agents: to report this to the user, run ${command}`);
  }
  return report.complete ? EXIT_OK : EXIT_PROBLEMS;
}

/**
 * The sessions NAMES with their groups and last regroups. A failed tmux inspection is the FAILURE and
 * blocks every session, whose pane and state are then unknown.
 */
async function inspectSessions(
  context: SessionContext,
  names: string[],
): Promise<{ sessions: Session[]; failure: string | undefined }> {
  const { crewList, ports, settings, stateDir } = context;
  let failure: string | undefined;
  const panes = (all: ProcessInfo[]): Pane[] => {
    try {
      return (ports.panes ?? inspectPanes)(all);
    } catch (error) {
      failure = errorMessage(error);
      return [];
    }
  };
  const observed = observeSessions(crewList, settings, { ...ports, panes }, names);
  const sessions = await Promise.all(
    observed.map(async (found): Promise<Session> => {
      const session: Session =
        failure === undefined
          ? namePrompt(ports.tmux, found)
          : { ...found, state: "blocked", reason: failure };
      const regroup = readLastRegroup(stateDir, session.conversation);
      return {
        ...session,
        group: await inspectGroup(context, session),
        ...(regroup ? { regroup } : {}),
      };
    }),
  );
  return { sessions, failure };
}

/** What is left to do for SESSIONS: start those that do not run, and open those that need the user. */
function nextSteps(root: string, sessions: Session[], paused: boolean | null): string[] {
  const waiting = sessions.filter(
    ({ pane, state, waitsForAnswer }) => pane && (waitsForAnswer || state === "blocked"),
  );
  const tmuxSessions = [...new Set(waiting.flatMap(({ tmuxSession }) => tmuxSession ?? []))];
  return [
    ...(paused || sessions.some(isStopped) ? [workspaceCommand(root, "start")] : []),
    ...tmuxSessions.map(attachLine),
  ];
}

/**
 * Report the selected sessions with their groups, Coordination Kit's identity checks, the wake pause,
 * the questions and unread messages of each crew, the Delivery Kit runner and the work of each app.
 */
async function statusReport(context: SessionContext, request: Request) {
  const { crewList, ports, settings } = context;
  const { root } = crewList;
  const names = selectedSessions(crewList, request);
  const crews = selectedCrews(crewList, request).map(({ address }) => address);
  const { failure, sessions } = await inspectSessions(context, names);
  const problems: Problem[] = [
    ...sessions
      .flatMap((session) => sessionProblems(context, session))
      .map((found) =>
        failure !== undefined && found.code === "session-blocked"
          ? { ...found, code: "tmux-unavailable" }
          : found,
      ),
    ...unverifiedGroupProblems(sessions),
    ...remoteOriginProblems(
      settings,
      root,
      sessions
        .filter(({ harness }) => harness === "claude")
        .map(({ cwd, launchCwd }) => launchCwd ?? cwd),
    ),
  ];
  const warnings: Problem[] = [];
  let complete = failure === undefined;
  let check: CrewCheckReport | null = null;
  try {
    // Without a crew the command would check them all.
    if (crews.length) {
      check = crewCheck(ports, root, crews);
      problems.push(...check.problems);
      warnings.push(...check.warnings);
    }
  } catch (error) {
    complete = false;
    problems.push(problem("crew-check-unavailable", errorMessage(error), "coordination-kit"));
  }
  // One `coordination-kit status` gives the store and the wake pause.
  const store = readCoordinationStore(ports, root);
  const { paused } = store;
  if (paused === null) {
    complete = false;
    problems.push(
      problem(
        "wakes-unavailable",
        `coordination-kit status did not report the wake pause: ${String(store.reason)}`,
        "wakes",
      ),
    );
  }
  const coordination = countCoordination(crews, store);
  if (coordination.status === "unavailable") {
    complete = false;
    problems.push(
      problem(
        "coordination-unavailable",
        `status unavailable: ${String(coordination.reason)}`,
        "coordination-kit",
      ),
    );
  }
  const configuredBy = deliverySources(root, crewList, settings);
  const delivery = configuredBy.length
    ? deliveryDiagnostics(ports, root)
    : { runner: { status: "not configured" }, apps: [] };
  if (delivery.runner.status === "unavailable") {
    complete = false;
    problems.push(
      problem(
        "delivery-unavailable",
        `status unavailable: ${String(delivery.runner.reason)}`,
        "delivery-kit",
      ),
    );
  }
  let work: AppWork[] = [];
  try {
    const list = readWorkList(ports, root);
    const apps = selectedCrews(crewList, request).map(({ app }) => app);
    const read = readWork(
      list,
      apps,
      delivery.runner.status === "unavailable" ? null : delivery.apps,
    );
    ({ work } = read);
    problems.push(...read.problems);
    // Without the store, which has its own problem above, the progress of the items is unknown.
    complete &&= list.storeRead && !read.problems.length;
  } catch (error) {
    complete = false;
    problems.push(problem("work-unavailable", errorMessage(error), "coordination-kit"));
  }
  problems.push(...staleServerProblems(crewList, store, names));
  return {
    schema: 5,
    complete,
    revision: crewList.revision,
    crewCheck: check,
    wakes: { paused },
    coordination,
    delivery: { managed: settings.deliveryManaged, configuredBy, ...delivery },
    sessions: sessions.map((session) => reportedSession(session)),
    work,
    next: nextSteps(root, sessions, paused),
    problems,
    warnings,
  };
}
