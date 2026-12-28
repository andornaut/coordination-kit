// What a conversation that a `/clear` or `/new` started gets of the kit: the startup instructions, and
// the model and effort that a new conversation starts with.
import type { ModelConfig } from "../../core/configuration/launch.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { workOf } from "../sessionList.ts";
import type { Ports, StartupMessage, WorkspaceSettings } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { owedInstructions, oweInstructions } from "./owedInstructions.ts";
import { startupInstructions } from "./startupInstructions.ts";
import { sendStartupMessage } from "./startupMessage.ts";

/** The model and effort that ROOT configures for the new conversations of HARNESS. */
export function configuredModel(root: string, harness: "codex" | "pi"): ModelConfig {
  const { effort, model } = readWorkspaceSettings(root)[harness];
  return { ...(effort === undefined ? {} : { effort }), ...(model === undefined ? {} : { model }) };
}

/** Send the new conversation of ENTRY its startup instructions; see sendStartupMessage. */
export async function sendClearedInstructions(
  ports: Ports,
  settings: WorkspaceSettings,
  sessionList: SessionList,
  entry: SessionEntry,
): Promise<StartupMessage> {
  const work = workOf(await ports.coordination.sessionCheck([entry.address]), entry.name);
  const instructions = startupInstructions({ sessionList, ports, settings }, entry, work);
  return sendStartupMessage(ports, sessionList, entry, instructions, "clear");
}

/**
 * Run MOVE, which moves a session of ROOT to CONVERSATION, and send it the startup instructions once.
 * REGISTERED tells whether a session has CONVERSATION. An interrupted run leaves the instructions
 * owed, so that the next one or a start sends them.
 */
export async function followCleared(
  ports: Ports,
  root: string,
  conversation: string,
  registered: () => boolean,
  move: () => Promise<unknown>,
): Promise<void> {
  const { stateDir } = workspaceLayout({ root });
  if (!registered()) {
    oweInstructions(stateDir, conversation, { items: [], lost: [] });
  }
  await move();
  if (!registered() || !owedInstructions(stateDir, conversation)) {
    return;
  }
  const list = ports.coordination.sessionList();
  const entry = Object.values(list.sessions).find((each) => each.conversation === conversation);
  if (entry) {
    await sendClearedInstructions(ports, readWorkspaceSettings(root), list, entry);
  }
}
