// Vibe's start. A Vibe that cannot open its conversation, as with an unknown model, goes on running with
// an empty prompt that does nothing, and only its screen tells. Its relay connects it to the wake service.
import { vibeLostFolder } from "../../adapters/vibe/session.ts";
import { sessionLabel } from "../../core/address.ts";
import { probeService } from "../../service/probe.ts";
import { namePrompt, vibeAsksTrust } from "../panes/prompt.ts";
import { type Problem, problem, restartCommand } from "../problems.ts";
import { observeCurrent, type SessionContext } from "../sessions/context.ts";
import { isStopped } from "../sessions/plan.ts";
import type { Session, SystemPorts } from "../types.ts";

const POLL_MS = 250;
/** Vibe opens its conversation in about 2 seconds. A later failure shows in `status`. */
const START_MS = 10_000;

/** Whether TEXT shows a Vibe that is still opening its conversation. */
const opening = (text: string): boolean =>
  !/^>/m.test(text) || /^\s*[^\w\s]{1,2}\s+Initializing…/mu.test(text);

/**
 * Wait until the Vibe session NAME opened its conversation and is connected to the wake service, or until
 * something blocks it.
 */
export async function settleVibe(
  context: SessionContext,
  name: string,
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
          "no connection to the wake service, so messages do not wake it. If its window shows another " +
            `conversation, go back to its own. Else run ${restartCommand(session)}. If that does not ` +
            "help, the kit cannot wake the installed Vibe: tell the session to run msg list",
          sessionLabel(session),
        ),
      );
}

/**
 * Whether the Vibe session NAME runs and only a new launch makes it work, as without the conversation that
 * it could not open. Without TRUSTED, its question whether to trust the folder stays for the user.
 */
export function failedVibe(
  { observe, ports }: SessionContext,
  name: string,
  trusted: boolean,
): boolean {
  const session = observe(name);
  return (
    session?.state === "live" &&
    namePrompt(ports.tmux, session).state === "blocked" &&
    (trusted || !vibeAsksTrust(ports.tmux(["capture-pane", "-p", "-t", String(session.pane)])))
  );
}

/**
 * SESSION, blocked when it is a live Vibe session whose folder was renamed or removed: Vibe goes on with
 * the conversation, but every command of its shell fails. Vibe ignores a `/cd` to the folder that it was
 * started in, so the user has to go through another one. It also drops the permission mode, which a restart sets.
 */
export function nameLostFolder(ports: Pick<SystemPorts, "env">, session: Session): Session {
  const { conversation, cwd, harness, state } = session;
  const lost =
    harness === "vibe" && state === "live"
      ? vibeLostFolder(ports.env ?? process.env, conversation)
      : null;
  return lost === null
    ? session
    : {
        ...session,
        state: "blocked",
        reason:
          `Vibe still works in ${lost}, which does not exist, so its commands fail. In its pane, run ` +
          `/cd .. and then /cd ${cwd}, then run ${restartCommand(session)}`,
      };
}
