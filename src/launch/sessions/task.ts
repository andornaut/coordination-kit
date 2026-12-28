// The one-off task that `session start --task` gives a session at an address of its own. A private file
// names the message that carries the task. Once that message is closed, `session stop` ends the session for good.
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

import { isTask, roleOf, sessionArgs, sessionLabel } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import type { SessionEntry } from "../coordination.ts";
import { sessionEntry } from "../sessionList.ts";
import type { Ports } from "../types.ts";
import { kitCommand, workspaceLayout } from "../workspace.ts";
import { requestContext, type SessionContext } from "./context.ts";
import { runDetachedFor } from "./grouping.ts";
import { conversationsOf } from "./plan.ts";
import { frontendFile, readPrivateJson, writePrivate } from "./privateFile.ts";

const taskFile = (stateDir: string, conversation: string) =>
  frontendFile(stateDir, conversation, "task.json");

/** The ID of the message with the task of ENTRY, also after a clear, or undefined without a task. */
function taskOf(stateDir: string, entry: SessionEntry): string | undefined {
  if (!isTask(entry.address)) {
    // The conversation of an ended task can join a role.
    return undefined;
  }
  return [...conversationsOf(entry)]
    .map((conversation) => readPrivateJson(taskFile(stateDir, conversation)))
    .find((id) => typeof id === "string");
}

/**
 * Send TASK to the session NAME as the caller, and return the ID of the message. The file is written
 * first, so that no task arrives whose close would not end the session. An ID that was never sent
 * is of no closed message.
 */
export async function sendTask(
  { ports, sessionList, stateDir }: SessionContext,
  name: string,
  task: string,
): Promise<string> {
  const { address, conversation } = sessionEntry(sessionList, name);
  const { root } = sessionList;
  const id = randomUUID();
  const send = kitCommand(root, ports, `msg send --to ${roleOf(address)} --body TEXT`);
  const close = kitCommand(root, ports, `msg close ${id}`);
  writePrivate(taskFile(stateDir, conversation), `${JSON.stringify(id)}\n`);
  await ports.coordination.sendAsCaller({
    id,
    session: name,
    body: (answerable) =>
      [
        task.trimEnd(),
        "",
        "This is a one-off task, and this session was started for it. When it is done:",
        answerable
          ? "1. Send the result to the sender of this message."
          : `1. Send the result with \`${send}\`.`,
        `2. Run \`${close}\`. That ends this session and its address. The conversation stays.`,
        "Do not close the message while anything of the task is outstanding, such as an answer from the user.",
        "",
      ].join("\n"),
  });
  return id;
}

/**
 * Remove the stopped session NAME, and with it its address, when the message with its task is closed.
 * Returns whether it did.
 */
export async function removeFinished(
  { ports, sessionList, stateDir }: SessionContext,
  name: string,
): Promise<boolean> {
  const entry = sessionEntry(sessionList, name);
  const id = taskOf(stateDir, entry);
  if (id === undefined || !(await ports.coordination.messageClosed(id))) {
    return false;
  }
  await ports.coordination.removeStopped(name);
  for (const conversation of conversationsOf(entry)) {
    rmSync(taskFile(stateDir, conversation), { force: true });
  }
  return true;
}

/**
 * Have a detached process stop each session of ROOT whose task is in one of the closed messages IDS,
 * once it is idle. Returns a warning for each one that could not be scheduled.
 */
export function endTasks(ports: Ports, root: string, ids: readonly string[]): string[] {
  const { stateDir } = workspaceLayout({ root });
  return Object.values(ports.coordination.sessionList().sessions)
    .filter((entry) => ids.includes(taskOf(stateDir, entry) ?? ""))
    .flatMap((entry) => {
      try {
        runDetachedFor(requestContext(ports, { root }), "stop", entry.name);
        return [];
      } catch (error) {
        return [
          `${sessionLabel(entry)} still runs, although its task is closed: ${errorMessage(error)}. ` +
            `Run session stop ${sessionArgs(entry)}`,
        ];
      }
    });
}
