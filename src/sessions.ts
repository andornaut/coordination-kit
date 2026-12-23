// `workspace-kit status` and `instructions`, and the problems that other commands report alike.
import { remoteOriginProblems } from "./claude-launch.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./command-line.ts";
import {
  countCoordination,
  crewCheck,
  readCoordinationStore,
  readCrewList,
  selectedCrews,
  selectedSessions,
  staleServerProblems,
} from "./coordination-cli.ts";
import { deliveryDiagnostics } from "./delivery-runner.ts";
import { owedInstructions } from "./owed-instructions.ts";
import { namePrompt } from "./pane-prompt.ts";
import { type Problem, problem, sendInstructionsAction } from "./problems.ts";
import { printReport } from "./report.ts";
import { type SessionContext, sessionContext } from "./session-context.ts";
import { inspectGroup, readLastRegroup } from "./session-grouping.ts";
import { startupInstructions } from "./session-instructions.ts";
import { sendInstructions, sessionProblems } from "./session-launch.ts";
import { inspectPanes, observeSessions } from "./session-observation.ts";
import { reportedSession, verification } from "./session-plan.ts";
import type {
  CrewCheckReport,
  Orientation,
  Pane,
  Ports,
  ProcessInfo,
  Request,
  Session,
  Work,
} from "./types.ts";
import { errorMessage } from "./values.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

/**
 * Run a parsed `status` or `instructions`. Both print one report and exit 0, except that
 * `instructions --send` exits 1 when it reports an orientation as not-sent or unavailable.
 */
export async function runSessionCommand(ports: Ports, request: Request): Promise<number> {
  const { command } = request;
  if (command !== "status" && command !== "instructions") {
    throw new Error(`Run workspace-kit ${command} through its own entry point`);
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  const settings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
  const context = sessionContext(ports, settings, readCrewList(ports, root));
  const report =
    command === "status"
      ? await statusReport(context, request)
      : instructionsReport(context, request);
  printReport(ports, request, report);
  const unsent = report.sessions.some(({ orientation }) => isUnsent(orientation));
  return request.send && unsent ? EXIT_PROBLEMS : EXIT_OK;
}

/** Whether an attempt to send a session's instructions did not store them. */
export const isUnsent = (orientation: Orientation | undefined): boolean =>
  orientation !== undefined && ["not-sent", "unavailable"].includes(orientation.state);

export const unsentProblem = (name: string, orientation: Orientation | undefined): Problem =>
  problem(
    "instructions-not-sent",
    `${name}: startup instructions not sent: ${String(orientation?.reason)}. ${sendInstructionsAction(name)}`,
    name,
  );

/** A problem for each of SESSIONS whose group is not verified. */
export function unverifiedGroupProblems(
  sessions: Pick<Session, "group" | "name" | "regroup">[],
): Problem[] {
  return sessions
    .filter(({ group }) => group?.state === "unverified")
    .map(({ group, name, regroup }) =>
      problem(
        "group-unverified",
        `${name}: the session's group in its app is not verified: ${String(group?.reason)}. ${
          regroup?.action === "scheduled"
            ? "A regroup is scheduled for when the session is idle"
            : `Run workspace-kit regroup ${name}`
        }`,
        name,
      ),
    );
}

/** The items of session NAME in a crew check, which must precede the session's start. */
export function workOf({ sessions }: Pick<CrewCheckReport, "sessions">, name: string): Work {
  const { items = [], lost = [] } = sessions.find((session) => session.name === name) ?? {};
  return { items, lost };
}

const reportHead = ({ crewList }: SessionContext) => ({
  revision: crewList.revision,
  verification,
  codexControlSocket: crewList.codexControlSocket,
});

/** Write the startup instructions of the selected sessions, and send them with --send. */
function instructionsReport(context: SessionContext, request: Request) {
  const { crewList, ports, settings, stateDir } = context;
  const observed = observeSessions(
    crewList,
    settings,
    ports,
    selectedSessions(crewList, request),
  ).map((session) => namePrompt(ports.tmux, session));
  const crews = [...new Set(observed.map(({ crew }) => crew))];
  const check: Pick<CrewCheckReport, "sessions"> = crews.length
    ? crewCheck(ports, crewList.root, crews)
    : { sessions: [] };
  const problems = observed.flatMap((session) => sessionProblems(context, session));
  const sessions = observed.map((session): Session => {
    const work = owedInstructions(stateDir, session.conversation) ?? workOf(check, session.name);
    return {
      ...reportedSession(session),
      instructions: startupInstructions(crewList, session, work),
      ...(request.send
        ? { orientation: sendInstructions(context, session.name, work, "request") }
        : {}),
    };
  });
  // After the send, so that an exit status of 1 comes with its problem.
  problems.push(
    ...sessions
      .filter(({ orientation }) => isUnsent(orientation))
      .map(({ name, orientation }) => unsentProblem(name, orientation)),
  );
  return { schema: 4, ...reportHead(context), sessions, problems, warnings: [] };
}

/**
 * Report the selected sessions with their groups, Coordination Kit's identity checks, the wake pause,
 * the questions and unread messages of each crew, and the Delivery Kit runner.
 */
async function statusReport(context: SessionContext, request: Request) {
  const { crewList, ports, settings, stateDir } = context;
  const { root } = crewList;
  const names = selectedSessions(crewList, request);
  const crews = selectedCrews(crewList, request).map(({ address }) => address);
  // A failed tmux inspection blocks every session, whose pane and state are then unknown.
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
    problems.push(problem("crew-check-unavailable", errorMessage(error)));
  }
  // One `coordination-kit status` gives the store and the wake pause.
  const store = readCoordinationStore(ports, root);
  let paused = store.paused;
  let pauseFailure = `coordination-kit status did not report the wake pause: ${String(store.reason)}`;
  if (ports.wakePaused) {
    try {
      paused = ports.wakePaused();
    } catch (error) {
      paused = null;
      pauseFailure = errorMessage(error);
    }
  }
  if (paused === null) {
    complete = false;
    problems.push(problem("wakes-unavailable", pauseFailure));
  }
  const coordination = countCoordination(crews, store);
  if (coordination.status === "unavailable") {
    complete = false;
    problems.push(
      problem(
        "coordination-unavailable",
        `coordination-kit status unavailable: ${String(coordination.reason)}`,
      ),
    );
  }
  const delivery = deliveryDiagnostics(ports, root);
  if (delivery.runner.status === "unavailable") {
    complete = false;
    problems.push(
      problem(
        "delivery-unavailable",
        `delivery-kit status unavailable: ${String(delivery.runner.reason)}`,
      ),
    );
  }
  problems.push(...staleServerProblems(crewList, store, names));
  return {
    schema: 3,
    complete,
    ...reportHead(context),
    crewCheck: check,
    wakes: { paused },
    coordination,
    delivery: { managed: settings.deliveryManaged, ...delivery },
    sessions: sessions.map((session) => reportedSession(session)),
    problems,
    warnings,
  };
}
