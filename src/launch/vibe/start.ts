// Vibe's start. A Vibe that cannot open its conversation, as with an unknown model, goes on running with
// an empty prompt that does nothing, and only its screen tells.
import { namePrompt } from "../panes/prompt.ts";
import { observeCurrent, type SessionContext } from "../sessions/context.ts";
import { isStopped } from "../sessions/plan.ts";
import type { Session } from "../types.ts";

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
