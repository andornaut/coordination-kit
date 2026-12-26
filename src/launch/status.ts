// What the sessions, wakes, coordination, delivery and work of the workspace are now.
import { errorMessage } from "../core/errors.ts";
import { type AppWork, readWork } from "./appWork.ts";
import { remoteOriginProblems } from "./claude/launch.ts";
import type { CoordinationStore, CrewCheckReport, CrewList } from "./coordination.ts";
import { selectedCrews, selectedSessions, sessionEntry } from "./crewList.ts";
import { deliveryDiagnostics, deliverySources } from "./delivery/deliveryRunner.ts";
import { namePrompt } from "./panes/prompt.ts";
import { type Problem, problem, restartCommand } from "./problems.ts";
import { answerText, attachLine, type Report, reported } from "./report.ts";
import { requestContext, type SessionContext } from "./sessions/context.ts";
import { inspectGroup, readLastRegroup, unverifiedGroupProblems } from "./sessions/grouping.ts";
import { sessionProblems } from "./sessions/launch.ts";
import { inspectPanes, observeSessions } from "./sessions/observation.ts";
import { isStopped, reportedSession } from "./sessions/plan.ts";
import type { Pane, Ports, ProcessInfo, Request, Session } from "./types.ts";
import { kitCommand } from "./workspace.ts";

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
function nextSteps(
  { crewList, ports }: SessionContext,
  sessions: Session[],
  paused: boolean,
): string[] {
  const waiting = sessions.filter(
    ({ pane, state, waitsForAnswer }) => pane && (waitsForAnswer || state === "blocked"),
  );
  const tmuxSessions = [...new Set(waiting.flatMap(({ tmuxSession }) => tmuxSession ?? []))];
  return [
    ...(paused || sessions.some(isStopped) ? [kitCommand(crewList.root, ports, "crew start")] : []),
    ...tmuxSessions.map(attachLine),
  ];
}

/**
 * Report the sessions that REQUEST selects with their groups, the crew check, the wake pause, the
 * questions and unread messages of each crew, the Delivery Kit runner and the work of each app.
 */
export async function runStatus(ports: Ports, request: Request) {
  const context = requestContext(ports, request);
  const { crewList, settings } = context;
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
      check = await ports.coordination.crewCheck(crews);
      problems.push(...check.problems);
      warnings.push(...check.warnings);
    }
  } catch (error) {
    complete = false;
    problems.push(problem("crew-check-unavailable", errorMessage(error), "crew check"));
  }
  const store = ports.coordination.store();
  const paused = ports.coordination.wakesPaused();
  const coordination = countCoordination(crews, store);
  if (coordination.status === "unavailable") {
    complete = false;
    problems.push(
      problem(
        "coordination-unavailable",
        `the store is unavailable: ${String(coordination.reason)}`,
        "store",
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
    const list = ports.coordination.workList();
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
    problems.push(problem("work-unavailable", errorMessage(error), "work"));
  }
  problems.push(...staleServerProblems(crewList, store, names));
  return reported(5, {
    complete,
    revision: crewList.revision,
    crewCheck: check,
    wakes: { paused },
    coordination,
    delivery: { managed: settings.deliveryManaged, configuredBy, ...delivery },
    sessions: sessions.map((session) => reportedSession(session)),
    work,
    next: nextSteps(context, sessions, paused),
    problems,
    warnings,
  });
}

/** The text of REPORT, with the command that says how an agent reports it. */
export const statusText = (root: string, ports: Ports, report: Report): string =>
  `${answerText(report)}For agents: to report this to the user, run ` +
  `${kitCommand(root, ports, "status --instructions")}\n`;

/** The counts of one crew; each is null when unknown. */
interface CrewCoordination {
  pendingQuestions: number | null;
  unread: number | null;
}

/** The coordination part of `status`: the store status and the counts of each selected crew. */
interface CoordinationReport {
  status: CoordinationStore["status"];
  reason?: string;
  crews: Record<string, CrewCoordination>;
}

/** Count the pending questions of each of CREWS and its unread messages. */
function countCoordination(crews: string[], store: CoordinationStore): CoordinationReport {
  const count = (matches: unknown[]) => (store.status === "unavailable" ? null : matches.length);
  return {
    status: store.status,
    ...(store.reason === undefined ? {} : { reason: store.reason }),
    crews: Object.fromEntries(
      crews.map((address) => [
        address,
        {
          pendingQuestions: count(store.pendingQuestions.filter(({ crew }) => crew === address)),
          unread: count(store.unread.filter(({ to }) => to === address)),
        },
      ]),
    ),
  };
}

/** A problem for each of the sessions NAMES whose wake server runs replaced code. */
function staleServerProblems(
  crewList: CrewList,
  store: CoordinationStore,
  names: string[],
): Problem[] {
  const stale = new Set(store.staleServers.map(({ session }) => session));
  return names
    .filter((name) => stale.has(name))
    .map((name) =>
      problem(
        "wake-server-stale",
        "the wake server runs a version of the kit that is no longer installed; " +
          `reconnect /mcp in the session, or run ${restartCommand(sessionEntry(crewList, name).name)}`,
        name,
      ),
    );
}
