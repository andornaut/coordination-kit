// The one-off task that `session start --task` gives a session at an address of its own. A private file
// names the message that carries the task. Once that message is closed, `session stop` ends the session for good.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { isTask, roleOf, sessionArgs, sessionLabel } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { sessionEntry } from "../sessionList.ts";
import type { Ports } from "../types.ts";
import { kitCommand, workspaceLayout } from "../workspace.ts";
import { requestContext, type SessionContext } from "./context.ts";
import { runDetachedFor } from "./grouping.ts";
import { readPrivateJson, writePrivate } from "./privateFile.ts";

const taskDirectory = (stateDir: string) => resolve(stateDir, "tasks");

/** The file of the session NAME, which keeps its name also after a clear. */
const taskFile = (stateDir: string, name: string) =>
  resolve(taskDirectory(stateDir), `${name}.json`);

/** The ID of the message with the task of a session, or undefined without a task. */
function taskOf(stateDir: string, { address, name }: SessionEntry): string | undefined {
  const id = isTask(address) ? readPrivateJson(taskFile(stateDir, name)) : null;
  return typeof id === "string" ? id : undefined;
}

/** Delete the files that no session with a one-off task of SESSION-LIST has. */
export function pruneTasks(sessionList: SessionList): void {
  const { stateDir } = workspaceLayout(sessionList);
  const kept = new Set(
    Object.values(sessionList.sessions)
      .filter(({ address }) => isTask(address))
      .map(({ name }) => `${name}.json`),
  );
  const directory = taskDirectory(stateDir);
  for (const name of existsSync(directory) ? readdirSync(directory) : []) {
    if (!kept.has(name)) {
      rmSync(resolve(directory, name), { force: true });
    }
  }
}

/**
 * The body of the message ID with TASK of the role ROLE. The session sends the result to the sender
 * when that is ANSWERABLE, else to the role.
 */
export function taskBody(
  ports: Pick<Ports, "entry">,
  { id, role, root, task }: { id: string; role: string; root: string; task: string },
  answerable: boolean,
): string {
  const send = kitCommand(root, ports, `msg send --to ${role} --body TEXT`);
  const close = kitCommand(root, ports, `msg close ${id}`);
  return [
    task.trimEnd(),
    "",
    "This is a one-off task, and this session was started for it. When it is done:",
    answerable
      ? "1. Send the result to the sender of this message."
      : `1. Send the result with \`${send}\`.`,
    `2. Run \`${close}\`. That ends this session and its address. The conversation stays.`,
    "Do not close the message while anything of the task is outstanding, such as an answer from the user.",
    "",
  ].join("\n");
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
  const { root } = sessionList;
  const role = roleOf(sessionEntry(sessionList, name).address);
  const id = randomUUID();
  writePrivate(taskFile(stateDir, name), `${JSON.stringify(id)}\n`);
  await ports.coordination.sendAsCaller({
    id,
    session: name,
    body: (answerable) => taskBody(ports, { id, role, root, task }, answerable),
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
  await ports.coordination.removeStopped(entry);
  rmSync(taskFile(stateDir, name), { force: true });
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
