import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { isIdle } from "../../adapters/codex/queue.ts";
import { CONVERSATION_ID_PATTERN, isRecord } from "../../core/validate.ts";
import type { CodexTarget, CodexThreadState } from "../types.ts";
import { codexProxy, type Transport, withCodexControl } from "./threadName.ts";

type Read = () => Promise<Record<string, unknown> & { cwd: string }>;
type Call = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/**
 * Whether DIRECTORY, which a thread records, belongs to TARGET. One that records the
 * working directory stays there until it is moved to the root. After a rename of the workspace root
 * the recorded path no longer exists, or is a link to the new one. After `workspace move` or
 * `project move` it can still exist, as one of the earlier roots.
 */
function belongs(
  directory: unknown,
  { cwd, earlierRoots, root }: CodexTarget,
): directory is string {
  if (typeof directory !== "string" || !isAbsolute(directory)) {
    return false;
  }
  const own = [cwd, root, ...earlierRoots];
  if (own.includes(directory)) {
    return true;
  }
  try {
    return own.includes(realpathSync(directory));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Fail unless SERVER, an `initialize` result, is a release from 0.179.0 on, the first that these
 * exchanges were tested with. The server updates itself, so a later one is accepted, and each
 * exchange checks the answers it uses. The version follows the name of the client that initialized
 * the server first, which can be any.
 */
export function requireQualified(server: unknown): void {
  const agent = isRecord(server) && typeof server.userAgent === "string" ? server.userAgent : "";
  const version = /^[^/]+\/((\d+)\.(\d+)\.\d+)(?:\s|$)/.exec(agent);
  if (!version || (Number(version[2]) === 0 && Number(version[3]) < 179)) {
    const found = version ? `, not ${version[1]}` : "";
    throw new Error(`Codex threads require a release of the app server from 0.179.0 on${found}`);
  }
}

/** Run ACTION with a verified reader of the exact root conversation. */
function withThread<T>(
  open: (socket: string) => Transport,
  timeoutMs: number,
  socket: string,
  target: CodexTarget,
  action: (read: Read, call: Call) => Promise<T>,
): Promise<T> {
  const { threadId } = target;
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    requireQualified(server);
    const read: Read = async () => {
      const result = await client.call("thread/read", { threadId, includeTurns: false });
      const thread = isRecord(result) ? result.thread : null;
      if (
        !isRecord(thread) ||
        thread.id !== threadId ||
        thread.parentThreadId != null ||
        !["cli", "vscode", "exec", "appServer"].includes(String(thread.source)) ||
        !belongs(thread.cwd, target) ||
        (thread.projectId !== null &&
          (typeof thread.projectId !== "string" || !CONVERSATION_ID_PATTERN.test(thread.projectId)))
      ) {
        throw new Error(`Codex did not confirm the exact root conversation ${threadId}`);
      }
      return { ...thread, cwd: thread.cwd };
    };
    return action(read, (method, params) => client.call(method, params));
  });
}

export async function groupCodexThread(
  open: (socket: string) => Transport,
  timeoutMs: number,
  socket: string,
  target: CodexTarget,
  verifyBinding: () => Promise<void>,
): Promise<"unchanged" | "set" | "deferred"> {
  const { root, threadId } = target;
  return withThread(open, timeoutMs, socket, target, async (read, call) => {
    const before = await read();
    if (before.cwd === root) {
      return "unchanged";
    }
    if (!isIdle(before)) {
      return "deferred";
    }
    await verifyBinding();
    await call("thread/settings/update", { threadId, cwd: root });
    for (let attempt = 0; attempt < 20; attempt++) {
      // Readback can lag the successful settings response.
      // eslint-disable-next-line no-await-in-loop
      const after = await read();
      if (after.projectId !== before.projectId) {
        throw new Error(`Codex conversation ${threadId} changed projects during grouping`);
      }
      if (after.cwd === root) {
        // eslint-disable-next-line no-await-in-loop
        await verifyBinding();
        return "set";
      }
      // eslint-disable-next-line no-await-in-loop
      await delay(100);
    }
    throw new Error(`Codex conversation ${threadId} did not confirm its grouping directory`);
  });
}

/** Read where the thread is and what it does, without a change. */
export function readCodexThreadGroup(
  open: (socket: string) => Transport,
  timeoutMs: number,
  socket: string,
  target: CodexTarget,
): Promise<CodexThreadState> {
  return withThread(open, timeoutMs, socket, target, async (read) => {
    const thread = await read();
    const status = isRecord(thread.status) ? thread.status : {};
    return {
      directory: thread.cwd,
      idle: isIdle(thread),
      unloaded: status.type === "notLoaded",
      // The server flags a question and an approval, and nothing else.
      waitsForAnswer: Array.isArray(status.activeFlags) && status.activeFlags.length > 0,
    };
  });
}

export function codexThreadGroup(socket: string, target: CodexTarget) {
  return readCodexThreadGroup(codexProxy, 15000, socket, target);
}

export function codexThreadGrouping(
  socket: string,
  target: CodexTarget,
  verifyBinding: () => Promise<void>,
) {
  return groupCodexThread(codexProxy, 15000, socket, target, verifyBinding);
}
