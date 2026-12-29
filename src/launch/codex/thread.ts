// Create a Codex conversation and interrupt its turn through the app server's control socket.
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { isIdle } from "../../adapters/codex/queue.ts";
import { withoutCaller } from "../../adapters/shared/caller.ts";
import type { ModelConfig } from "../../core/configuration/launch.ts";
import { errorMessage } from "../../core/errors.ts";
import { CONVERSATION_ID_PATTERN, isRecord } from "../../core/validate.ts";
import { processFailure } from "../delivery/kitProcess.ts";
import type { Env } from "../types.ts";
import { requireQualified } from "./grouping.ts";
import { codexProxy, CodexUnreachable, type Transport, withCodexControl } from "./threadName.ts";

type Open = (socket: string) => Transport;
type Client = Parameters<Parameters<typeof withCodexControl>[4]>[0];

const threadOf = (result: unknown): Record<string, unknown> => {
  const thread = isRecord(result) ? result.thread : null;
  if (!isRecord(thread)) {
    throw new Error("Codex returned no thread");
  }
  return thread;
};

async function isTrusted(client: Client, directory: string): Promise<boolean> {
  const result = await client.call("config/read", { cwd: directory, includeLayers: false });
  const config = isRecord(result) && isRecord(result.config) ? result.config : {};
  const project = isRecord(config.projects) ? config.projects[directory] : undefined;
  return isRecord(project) && project.trust_level === "trusted";
}

/**
 * Whether Codex trusts DIRECTORY. With GRANT, which needs the user's agreement, record the trust in
 * the user's Codex configuration first.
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
 * Create a conversation in CWD, with the model and effort that are given, without a model turn and
 * return its ID. Codex saves a thread only once it has content, which its name gives it. A read of
 * the turns fails while the thread is not saved. `thread/start` trusts CWD without asking, so the
 * caller must know that Codex trusts it.
 */
export function createThread(
  open: Open,
  timeoutMs: number,
  socket: string,
  cwd: string,
  name: string,
  { effort, model }: ModelConfig,
): Promise<string> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
    const { id: threadId } = threadOf(
      await client.call("thread/start", {
        cwd,
        ...(model === undefined ? {} : { model }),
        // The request has no field for the effort, only overrides of configuration keys.
        ...(effort === undefined ? {} : { config: { model_reasoning_effort: effort } }),
      }),
    );
    if (typeof threadId !== "string" || !CONVERSATION_ID_PATTERN.test(threadId)) {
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

/** Set the model and effort that are given for the later turns of THREAD-ID. */
export function setThreadModel(
  open: Open,
  timeoutMs: number,
  socket: string,
  threadId: string,
  { effort, model }: ModelConfig,
): Promise<void> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
    await client.call("thread/settings/update", {
      threadId,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
    });
  });
}

/**
 * Archive conversation THREAD-ID, which the user can undo. Codex refuses one that is archived
 * already and one that is gone with the same words, and neither has anything left to archive.
 */
export function archiveThread(
  open: Open,
  timeoutMs: number,
  socket: string,
  threadId: string,
): Promise<void> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
    try {
      await client.call("thread/archive", { threadId });
    } catch (error) {
      if (!errorMessage(error).startsWith("thread/archive failed: no rollout found ")) {
        throw error;
      }
    }
  });
}

const isRunning = (thread: Record<string, unknown>) =>
  !isIdle(thread) && isRecord(thread.status) && thread.status.type !== "notLoaded";

/** Whether a conversation runs a turn in the app server at SOCKET. None does without a server. */
export async function readBusy(open: Open, timeoutMs: number, socket: string): Promise<boolean> {
  try {
    return await withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
      requireQualified(server);
      const loaded = await client.call("thread/loaded/list", {});
      if (!isRecord(loaded) || !Array.isArray(loaded.data)) {
        throw new Error("Codex returned no list of loaded conversations");
      }
      for (const threadId of loaded.data as unknown[]) {
        // eslint-disable-next-line no-await-in-loop
        const read = await client.call("thread/read", { threadId, includeTurns: false });
        if (isRunning(threadOf(read))) {
          return true;
        }
      }
      // A further page can hold one that does.
      return Boolean(loaded.nextCursor);
    });
  } catch (error) {
    if (error instanceof CodexUnreachable) {
      return false;
    }
    throw error;
  }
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
    const loaded = await client.call("thread/loaded/list", {});
    if (!isRecord(loaded) || !Array.isArray(loaded.data)) {
      throw new Error("Codex returned no list of loaded conversations");
    }
    // A list of several pages does not prove that the conversation is absent.
    if (!loaded.nextCursor && !loaded.data.includes(threadId)) {
      return false;
    }
    const read = async (includeTurns: boolean) =>
      threadOf(await client.call("thread/read", { threadId, includeTurns }));
    if (!isRunning(await read(false))) {
      return false;
    }
    const { turns } = await read(true);
    const turn = (Array.isArray(turns) ? (turns as unknown[]) : []).findLast(
      (candidate) => isRecord(candidate) && candidate.status === "inProgress",
    );
    if (!isRecord(turn)) {
      throw new Error(`Codex names no running turn of conversation ${threadId}`);
    }
    await client.call("turn/interrupt", { threadId, turnId: turn.id });
    // The exchange's time limit ends the wait.
    // eslint-disable-next-line no-await-in-loop
    while (isRunning(await read(false))) {
      // eslint-disable-next-line no-await-in-loop
      await delay(200);
    }
    return true;
  });
}

/**
 * Start the Codex app server, which does not come back by itself after a reboot. A running one
 * stays.
 */
export function startCodexServer(env: Env): void {
  const result = spawnSync("codex", ["app-server", "daemon", "start"], {
    encoding: "utf8",
    env: withoutCaller(env),
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 30000,
  });
  if (result.status !== 0) {
    throw new Error(`The Codex app server did not start: ${processFailure(result)}`);
  }
}

export const startCodexThread = (
  socket: string,
  cwd: string,
  name: string,
  choice: ModelConfig,
): Promise<string> => createThread(codexProxy, 15000, socket, cwd, name, choice);

export const codexThreadModel = (
  socket: string,
  threadId: string,
  choice: ModelConfig,
): Promise<void> => setThreadModel(codexProxy, 15000, socket, threadId, choice);

export const codexThreadArchive = (socket: string, threadId: string): Promise<void> =>
  archiveThread(codexProxy, 10000, socket, threadId);

export const codexTrust = (socket: string, directory: string, grant: boolean): Promise<boolean> =>
  readTrust(codexProxy, 10000, socket, directory, grant);

export const codexBusy = (socket: string): Promise<boolean> => readBusy(codexProxy, 10000, socket);

export const interruptCodexTurn = (socket: string, threadId: string): Promise<boolean> =>
  interruptTurn(codexProxy, 10000, socket, threadId);
