// Create a Codex conversation and interrupt its turn through the app server's control socket.
import { setTimeout as delay } from "node:timers/promises";

import { isIdle, requireQualified } from "./codex-grouping.ts";
import { codexProxy, type Transport, withCodexControl } from "./codex-thread-name.ts";
import { CONVERSATION_ID, isObject } from "./coordination-cli.ts";

type Open = (socket: string) => Transport;
type Client = Parameters<Parameters<typeof withCodexControl>[4]>[0];

const threadOf = (result: unknown): Record<string, unknown> => {
  const thread = isObject(result) ? result.thread : null;
  if (!isObject(thread)) {
    throw new Error("Codex returned no thread");
  }
  return thread;
};

async function isTrusted(client: Client, directory: string): Promise<boolean> {
  const result = await client.call("config/read", { cwd: directory, includeLayers: false });
  const config = isObject(result) && isObject(result.config) ? result.config : {};
  const project = isObject(config.projects) ? config.projects[directory] : undefined;
  return isObject(project) && project.trust_level === "trusted";
}

/**
 * Whether Codex trusts DIRECTORY. With GRANT, which needs the user's agreement, record the trust in the
 * user's Codex configuration first.
 */
export function readTrust(
  open: Open,
  timeoutMs: number,
  socket: string,
  directory: string,
  grant: boolean,
): Promise<boolean> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
    if (grant) {
      // The path is quoted in the key path.
      // eslint-disable-next-line no-control-regex
      if (/["\\\x00-\x1f]/.test(directory)) {
        throw new Error(`Codex trust cannot be recorded for the path ${JSON.stringify(directory)}`);
      }
      await client.call("config/value/write", {
        keyPath: `projects."${directory}".trust_level`,
        value: "trusted",
        mergeStrategy: "upsert",
      });
    }
    return isTrusted(client, directory);
  });
}

/**
 * Create a conversation in CWD without a model turn and return its ID. Codex saves a thread only once
 * it has content, which its name gives it. A read of the turns fails while the thread is not saved.
 * `thread/start` trusts CWD without asking, so the caller must know that Codex trusts it.
 */
export function createThread(
  open: Open,
  timeoutMs: number,
  socket: string,
  cwd: string,
  name: string,
): Promise<string> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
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

export const startCodexThread = (socket: string, cwd: string, name: string): Promise<string> =>
  createThread(codexProxy, 15000, socket, cwd, name);

export const codexTrust = (socket: string, directory: string, grant: boolean): Promise<boolean> =>
  readTrust(codexProxy, 10000, socket, directory, grant);

export const interruptCodexTurn = (socket: string, threadId: string): Promise<boolean> =>
  interruptTurn(codexProxy, 10000, socket, threadId);
