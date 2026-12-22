// Create a Codex conversation and interrupt its turn through the app server's control socket.
import { setTimeout as delay } from "node:timers/promises";

import { isIdle, requireQualified } from "./codex-grouping.ts";
import { codexProxy, type Transport, withCodexControl } from "./codex-thread-name.ts";
import { CONVERSATION_ID, isObject } from "./coordination-cli.ts";
import { DirectoryNotTrusted } from "./trust.ts";

type Open = (socket: string) => Transport;
type Client = Parameters<Parameters<typeof withCodexControl>[4]>[0];

const threadOf = (result: unknown): Record<string, unknown> => {
  const thread = isObject(result) ? result.thread : null;
  if (!isObject(thread)) {
    throw new Error("Codex returned no thread");
  }
  return thread;
};

/** Refuse a directory that is not trusted, because `thread/start` trusts it without asking. */
async function requireTrusted(client: Client, cwd: string): Promise<void> {
  const result = await client.call("config/read", { cwd, includeLayers: false });
  const config = isObject(result) && isObject(result.config) ? result.config : {};
  const project = isObject(config.projects) ? config.projects[cwd] : undefined;
  if (!isObject(project) || project.trust_level !== "trusted") {
    throw new DirectoryNotTrusted(`Codex does not trust ${cwd}`);
  }
}

/**
 * Create a conversation in CWD without a model turn and return its ID. Codex saves a thread only once
 * it has content, which its name gives it. A read of the turns fails while the thread is not saved.
 * TRUSTED is the user's agreement that Codex trusts CWD.
 */
export function createThread(
  open: Open,
  timeoutMs: number,
  socket: string,
  cwd: string,
  name: string,
  trusted: boolean,
): Promise<string> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
    if (!trusted) {
      await requireTrusted(client, cwd);
    }
    const { id: threadId } = threadOf(await client.call("thread/start", { cwd }));
    if (typeof threadId !== "string" || !CONVERSATION_ID.test(threadId)) {
      throw new Error("Codex returned no conversation ID");
    }
    await client.call("thread/name/set", { threadId, name });
    const saved = threadOf(await client.call("thread/read", { threadId, includeTurns: true }));
    if (saved.id !== threadId || saved.cwd !== cwd) {
      throw new Error(`Codex did not save the new conversation ${threadId}`);
    }
    return threadId;
  });
}

/** Interrupt the running turn of conversation THREAD-ID. Returns false when none runs. */
export function interruptTurn(
  open: Open,
  timeoutMs: number,
  socket: string,
  threadId: string,
): Promise<boolean> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
    const read = async (includeTurns: boolean) =>
      threadOf(await client.call("thread/read", { threadId, includeTurns }));
    const running = (thread: Record<string, unknown>) =>
      !isIdle(thread) && isObject(thread.status) && thread.status.type !== "notLoaded";
    if (!running(await read(false))) {
      return false;
    }
    const { turns } = await read(true);
    const turn = (Array.isArray(turns) ? (turns as unknown[]) : []).findLast(
      (candidate) => isObject(candidate) && candidate.status === "inProgress",
    );
    if (!isObject(turn)) {
      throw new Error(`Codex names no running turn of conversation ${threadId}`);
    }
    await client.call("turn/interrupt", { threadId, turnId: turn.id });
    // The exchange's time limit ends the wait.
    // eslint-disable-next-line no-await-in-loop
    while (running(await read(false))) {
      // eslint-disable-next-line no-await-in-loop
      await delay(200);
    }
    return true;
  });
}

export const startCodexThread = (
  socket: string,
  cwd: string,
  name: string,
  trusted: boolean,
): Promise<string> => createThread(codexProxy, 15000, socket, cwd, name, trusted);

export const interruptCodexTurn = (socket: string, threadId: string): Promise<boolean> =>
  interruptTurn(codexProxy, 10000, socket, threadId);
