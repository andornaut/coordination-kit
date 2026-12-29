// Vibe's start. A Vibe that cannot open its conversation, as with an unknown model, goes on running with
// an empty prompt that does nothing, and only its screen tells.
import { vibeLostFolder } from "../../adapters/vibe/session.ts";
import { namePrompt } from "../panes/prompt.ts";
import { restartCommand } from "../problems.ts";
import { observeCurrent, type SessionContext } from "../sessions/context.ts";
import { isStopped } from "../sessions/plan.ts";
import type { Session, SystemPorts } from "../types.ts";

const POLL_MS = 250;
/** Vibe opens its conversation in about 2 seconds. A later failure shows in `status`. */
const START_MS = 10_000;

/** Whether TEXT shows a Vibe that is still opening its conversation. */
const opening = (text: string): boolean =>
  !/^>/m.test(text) || /^\s*[^\w\s]{1,2}\s+Initializing…/mu.test(text);

/** Wait until the Vibe session NAME opened its conversation, or failed to, which blocks it. */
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
    const opened =
      session.state === "live" && !opening(ports.tmux(["capture-pane", "-p", "-t", session.pane]));
    if (opened || ports.now() >= deadline) {
      return namePrompt(ports.tmux, session, true);
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(POLL_MS);
  }
}

/** Whether the Vibe session NAME runs without the conversation that it could not open. */
export function failedVibe({ observe, ports }: SessionContext, name: string): boolean {
  const session = observe(name);
  return session?.state === "live" && namePrompt(ports.tmux, session).state === "blocked";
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
