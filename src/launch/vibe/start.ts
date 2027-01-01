// What is special about a running Vibe. One that cannot open its conversation, as with an unknown model, goes on
// with an empty prompt that does nothing, and only its screen tells.
import { vibeLostFolder } from "../../adapters/vibe/session.ts";
import { restartCommand } from "../problems.ts";
import type { Session, SystemPorts } from "../types.ts";

/** Whether TEXT shows a Vibe that is still opening its conversation. */
export const opening = (text: string): boolean =>
  !/^>/m.test(text) || /^\s*[^\w\s]{1,2}\s+Initializing…/mu.test(text);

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
