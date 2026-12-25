// `workspace-kit instruct`: write the startup instructions of sessions, and send them.
import { EXIT_OK, EXIT_PROBLEMS } from "./command-line.ts";
import { crewCheck, selectedSessions, workOf } from "./coordination-cli.ts";
import { owedInstructions } from "./owed-instructions.ts";
import { namePrompt } from "./pane-prompt.ts";
import { printReport } from "./report.ts";
import { requestContext, type SessionContext } from "./session-context.ts";
import { isUnsent, sendInstructions, sessionProblems, unsentProblems } from "./session-launch.ts";
import { observeSessions } from "./session-observation.ts";
import { reportedSession } from "./session-plan.ts";
import { startupInstructions } from "./startup-instructions.ts";
import type {
  CrewCheckReport,
  Ports,
  Request,
  Session,
  StartupInstructions,
  Work,
} from "./types.ts";

/** Run a parsed `instruct`. It exits 1 when a session did not get its instructions. */
export async function runInstruct(ports: Ports, request: Request): Promise<number> {
  const report = instructReport(requestContext(ports, request), request);
  printReport(ports, request, "cause", report);
  return report.sessions.some(({ startupMessage }) => isUnsent(startupMessage))
    ? EXIT_PROBLEMS
    : EXIT_OK;
}

/** The written instructions of SESSION, or null when that failed, which its message then reports. */
function writtenInstructions(
  context: SessionContext,
  session: Session,
  work: Work,
): StartupInstructions | null {
  try {
    return startupInstructions(context, session, work);
  } catch {
    return null;
  }
}

/** Write the startup instructions of the selected sessions, and send them. */
function instructReport(context: SessionContext, request: Request) {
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
      instructions: writtenInstructions(context, session, work),
      startupMessage: sendInstructions(context, session.name, work, "request"),
    };
  });
  // After the send, so that an exit status of 1 comes with its problem. One that a session has already is
  // the reason, and names the command that solves it.
  const known = new Set(problems.map(({ subject }) => subject));
  problems.push(
    ...sessions
      .filter(({ name }) => !known.has(name))
      .flatMap(({ name, startupMessage }) => unsentProblems(name, startupMessage)),
  );
  return { schema: 6, revision: crewList.revision, sessions, problems, warnings: [] };
}
