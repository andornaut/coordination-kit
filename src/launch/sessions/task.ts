// The work of a one-off session, at an address of its own: the task that `session start --task` sends it, or
// the item of `--work`. A private file names the message that carries a task. Once that message is closed, or
// the session no longer has the item, `session stop` ends the session for good.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

import { archiveVibe } from "../../adapters/vibe/archive.ts";
import { vibeClears } from "../../adapters/vibe/session.ts";
import { isOneOff, itemOf, roleOf, sessionArgs, sessionLabel } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import {
  holdLock,
  holdLockAsync,
  LockBusy,
  type LockHandle,
  LockMissing,
} from "../../core/files/lock.ts";
import { codexThreadArchive } from "../codex/thread.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { archivePiRoam } from "../pi/roam.ts";
import { type Problem, problem } from "../problems.ts";
import { codexSocket, sessionEntry } from "../sessionList.ts";
import type { Ports } from "../types.ts";
import { kitCommand, workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { requestContext, type SessionContext } from "./context.ts";
import { runDetachedFor, WHILE_FINISHED } from "./grouping.ts";
import { readPrivateJson, writePrivate } from "./privateFile.ts";

const taskDirectory = (stateDir: string) => resolve(stateDir, "tasks");

/** The file of the session NAME, which keeps its name also after a clear. */
const taskFile = (stateDir: string, name: string) =>
  resolve(taskDirectory(stateDir), `${name}.json`);

/** The lock of the process that waits to end the session NAME. */
const endFile = (stateDir: string, name: string) =>
  resolve(taskDirectory(stateDir), `${name}.lock`);

/** The ID of the message with the task of a session, or undefined without a task. */
function taskOf(stateDir: string, { address, name }: SessionEntry): string | undefined {
  const id = isOneOff(address) ? readPrivateJson(taskFile(stateDir, name)) : null;
  return typeof id === "string" ? id : undefined;
}

/** Delete the files that no one-off session of SESSION-LIST has. */
export function pruneTasks(sessionList: SessionList): void {
  const { stateDir } = workspaceLayout(sessionList);
  const kept = new Set(
    Object.values(sessionList.sessions)
      .filter(({ address }) => isOneOff(address))
      .flatMap(({ name }) => [`${name}.json`, `${name}.lock`]),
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
    `2. Run \`${close}\`. That ends this session and its address. ` +
      "The conversation stays, in Codex, Vibe and Pi Roam in the archive.",
    "Do not close the message while anything of the task is outstanding, such as an answer from the user.",
    "If you stop before the task is done, send the reason the same way and leave the message open.",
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
 * Whether ENTRY is a one-off session whose task is closed, or that lost its item. One that never got
 * it goes on with a repeated start. LOSERS are the sessions that lost theirs, by default read now.
 */
export async function isFinished(
  { ports, stateDir }: Pick<SessionContext, "ports" | "stateDir">,
  entry: SessionEntry,
  losers?: readonly string[],
): Promise<boolean> {
  if (itemOf(entry.address) !== undefined) {
    return (losers ?? (await ports.coordination.itemLosers())).includes(entry.name);
  }
  const id = taskOf(stateDir, entry);
  return id !== undefined && (await ports.coordination.messageClosed(id));
}

type Removed = Pick<SessionEntry, "address" | "conversation" | "harness">;

/**
 * Archive the conversation of a removed one-off session of ROOT in Codex, Vibe or Pi Roam. Returns why that
 * failed, or undefined.
 */
async function archiveConversation(
  ports: Ports,
  root: string,
  { conversation, harness }: Removed,
): Promise<string | undefined> {
  try {
    if (harness === "codex") {
      const archive = ports.codexThreadArchive ?? codexThreadArchive;
      await archive(codexSocket(ports.coordination.sessionList()), conversation);
    } else if (harness === "pi-roam") {
      archivePiRoam(ports, readWorkspaceSettings(root), conversation);
    } else if (harness === "vibe") {
      const env = ports.env ?? process.env;
      await (ports.vibeArchive ?? archiveVibe)(env, [
        conversation,
        ...vibeClears(env, conversation),
      ]);
    }
    return undefined;
  } catch (error) {
    const next =
      harness === "codex"
        ? `Run codex archive ${conversation}`
        : harness === "vibe"
          ? "Archive it in Vibe"
          : "Archive it on the server's page";
    return `removed, but its conversation ${conversation} was not archived: ${errorMessage(error)}. ${next}`;
  }
}

/** A warning that the conversation of the removed SESSION was not archived, for REASON. */
export const archiveWarning = (session: Pick<Removed, "address" | "harness">, reason: string) =>
  problem("conversation-not-archived", reason, sessionLabel(session));

/** Archive the conversation of the one-off session REMOVED before its work was finished. Returns warnings. */
export async function archiveRemoved(
  ports: Ports,
  root: string,
  removed: Removed,
): Promise<Problem[]> {
  const reason = await archiveConversation(ports, root, removed);
  return reason === undefined ? [] : [archiveWarning(removed, reason)];
}

/**
 * Remove the stopped session NAME, and with it its address, when its work is finished, and archive its
 * conversation. Returns null when it stays, else `archiveReason` when the conversation could not
 * be archived.
 */
export async function removeFinished(
  context: SessionContext,
  name: string,
): Promise<{ archiveReason?: string } | null> {
  const { ports, sessionList, stateDir } = context;
  const entry = sessionEntry(sessionList, name);
  if (!(await isFinished(context, entry))) {
    return null;
  }
  await ports.coordination.removeStopped(entry);
  for (const file of [taskFile(stateDir, name), endFile(stateDir, name)]) {
    rmSync(file, { force: true });
  }
  const archiveReason = await archiveConversation(ports, sessionList.root, entry);
  return archiveReason === undefined ? {} : { archiveReason };
}

/**
 * Have a detached process stop each one-off session of ROOT whose work is finished, once it
 * is idle, unless one waits for that already. Returns a warning for each one
 * that could not be scheduled.
 */
export async function endFinished(ports: Ports, root: string): Promise<string[]> {
  const context = requestContext(ports, { root });
  const oneOffs = Object.values(context.sessionList.sessions).filter(({ address }) =>
    isOneOff(address),
  );
  const losers = oneOffs.some(({ address }) => itemOf(address) !== undefined)
    ? await ports.coordination.itemLosers()
    : [];
  const warnings: string[] = [];
  for (const entry of oneOffs) {
    // eslint-disable-next-line no-await-in-loop
    if ((await isFinished(context, entry, losers)) && !isEnding(context.stateDir, entry.name)) {
      try {
        runDetachedFor(context, "stop", entry.name, [], WHILE_FINISHED);
      } catch (error) {
        warnings.push(
          `${sessionLabel(entry)} still runs, although its work is finished: ${errorMessage(error)}. ` +
            `Run session stop ${sessionArgs(entry)}`,
        );
      }
    }
  }
  return warnings;
}

/** Whether a process waits to end the finished session NAME. */
function isEnding(stateDir: string, name: string): boolean {
  try {
    holdLock(endFile(stateDir, name), {
      nonBlocking: true,
      readOnly: true,
      shared: true,
    }).release();
    return false;
  } catch (error) {
    if (error instanceof LockMissing) {
      return false;
    }
    if (error instanceof LockBusy) {
      return true;
    }
    throw error;
  }
}

/**
 * Run END, the scheduled stop of the finished session NAME, unless another process already waits to end
 * it. Then it returns null.
 */
export async function endOnce<T>(
  stateDir: string,
  name: string,
  end: () => Promise<T>,
  // It outlasts isEnding, which holds the lock for a moment.
  timeoutSeconds = 1,
): Promise<T | null> {
  mkdirSync(taskDirectory(stateDir), { mode: 0o700, recursive: true });
  let lock: LockHandle;
  try {
    lock = await holdLockAsync(endFile(stateDir, name), { timeoutSeconds });
  } catch (error) {
    if (error instanceof LockBusy) {
      return null;
    }
    throw error;
  }
  try {
    return await end();
  } finally {
    lock.release();
  }
}
