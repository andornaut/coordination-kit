// `crew instruct`: write the startup instructions of sessions, and send them.
import type { CrewCheckReport, Work } from "../coordination.ts";
import { selectedSessions, workOf } from "../crewList.ts";
import { owedInstructions } from "../instructions/owedInstructions.ts";
import { startupInstructions } from "../instructions/startupInstructions.ts";
import { namePrompt } from "../panes/prompt.ts";
import { type Report, reported } from "../report.ts";
import type { Ports, Request, Session, StartupInstructions } from "../types.ts";
import { requestContext, type SessionContext } from "./context.ts";
import { sendInstructions, sessionProblems, unsentProblems } from "./launch.ts";
import { observeSessions } from "./observation.ts";
import { reportedSession } from "./plan.ts";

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
export async function runInstruct(ports: Ports, request: Request): Promise<Report> {
  const context = requestContext(ports, request);
  const { crewList, settings, stateDir } = context;
  const names = selectedSessions(crewList, request);
  const observed = observeSessions(crewList, settings, ports, names).map((session) =>
    namePrompt(context.ports.tmux, session),
  );
  const crews = [...new Set(observed.map(({ crew }) => crew))];
  const check: Pick<CrewCheckReport, "sessions"> = crews.length
    ? await ports.coordination.crewCheck(crews)
    : { sessions: [] };
  const problems = observed.flatMap((session) => sessionProblems(context, session));
  const sessions: Session[] = [];
  for (const session of observed) {
    const work = owedInstructions(stateDir, session.conversation) ?? workOf(check, session.name);
    sessions.push({
      ...reportedSession(session),
      instructions: writtenInstructions(context, session, work),
      // eslint-disable-next-line no-await-in-loop
      startupMessage: await sendInstructions(context, session.name, work, "request"),
    });
  }
  // After the send, so that an exit status of 1 comes with its problem. One that a session has already is
  // the reason, and names the command that solves it.
  const known = new Set(problems.map(({ subject }) => subject));
  problems.push(
    ...sessions
      .filter(({ name }) => !known.has(name))
      .flatMap(({ name, startupMessage }) => unsentProblems(name, startupMessage)),
  );
  return reported(6, { revision: crewList.revision, sessions, problems, warnings: [] });
}
