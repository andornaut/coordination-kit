// The sessions that a process of the kit beside their harness connects to the wake service: those of Grok
// and Vibe.
import { sessionLabel } from "../../core/address.ts";
import { probeService } from "../../service/probe.ts";
import { asksTrust, namePrompt } from "../panes/prompt.ts";
import { type Problem, problem, restartCommand } from "../problems.ts";
import type { Session, SystemPorts } from "../types.ts";
import { observeCurrent, type SessionContext } from "./context.ts";
import { isStopped } from "./plan.ts";

const POLL_MS = 250;
/** Both open their conversation in about 2 seconds. A later failure shows in `status`. */
const START_MS = 10_000;

/**
 * Wait until the session NAME is connected to the wake service and its pane is not OPENING the
 * conversation, or until something blocks it.
 */
export async function settleConnected(
  context: SessionContext,
  name: string,
  opening: (text: string) => boolean = () => false,
): Promise<Session | undefined> {
  const { ports } = context;
  const deadline = ports.now() + START_MS;
  for (;;) {
    const session = observeCurrent(context, name);
    if (!session?.pane || (isStopped(session) && !session.shell)) {
      return session;
    }
    const named = namePrompt(ports.tmux, session, true);
    const ready =
      session.state === "live" &&
      (named.state === "blocked" ||
        (session.connected === true &&
          !opening(ports.tmux(["capture-pane", "-p", "-t", session.pane]))));
    if (ready || ports.now() >= deadline) {
      return named;
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(POLL_MS);
  }
}

/** Why the live SESSION can have no connection, and what to do. */
function unconnectedReason(session: Session): string {
  const restart = `run ${restartCommand(session)}`;
  return session.harness === "grok"
    ? "Its window can have several conversations open, as after /new, or Grok is not signed in there. To " +
        `connect it, ${restart}. Until then, tell the session to run msg list`
    : "If its window shows another conversation, go back to its own. Else " +
        `${restart}. If that does not help, the kit cannot wake the installed Vibe: tell the session to run msg list`;
}

/**
 * A problem for each live one of SESSIONS that should have a connection to the wake service and has none.
 * Without a service that answers, its own problem says why.
 */
export async function unconnectedProblems(
  { env = process.env }: Pick<SystemPorts, "env">,
  sessions: readonly Session[],
): Promise<Problem[]> {
  const found = sessions.filter(({ connected, state }) => state === "live" && connected === false);
  return found.length === 0 || (await probeService(env)).state !== "running"
    ? []
    : found.map((session) =>
        problem(
          "session-not-connected",
          `no connection to the wake service, so messages do not wake it. ${unconnectedReason(session)}`,
          sessionLabel(session),
        ),
      );
}

/**
 * Whether the session NAME runs and only a new launch makes it work, as without the conversation that
 * it could not open. Without TRUSTED, its question whether to trust the folder stays for the user.
 */
export function failedLaunch(
  { observe, ports }: SessionContext,
  name: string,
  trusted: boolean,
): boolean {
  const session = observe(name);
  return (
    session?.state === "live" &&
    namePrompt(ports.tmux, session).state === "blocked" &&
    (trusted ||
      !asksTrust(session.harness, ports.tmux(["capture-pane", "-p", "-t", String(session.pane)])))
  );
}
