import { setTimeout as delay } from "node:timers/promises";

import { codexProxy, type Transport, withCodexControl } from "./codex-thread-name.ts";
import { CONVERSATION_ID, isObject } from "./coordination-cli.ts";

interface Target {
  threadId: string;
  cwd: string;
  nativeCwd: string;
}

export async function groupCodexThread(
  open: (socket: string) => Transport,
  timeoutMs: number,
  socket: string,
  { cwd, nativeCwd, threadId }: Target,
  verifyBinding: () => void,
): Promise<"unchanged" | "set" | "deferred"> {
  return withCodexControl(open, timeoutMs, socket, true, async (client, server) => {
    if (
      !isObject(server) ||
      typeof server.userAgent !== "string" ||
      !/^(?:workspace-kit|codex-tui)\/0\.179\.0(?:\s|$)/.test(server.userAgent)
    ) {
      throw new Error("Codex grouping requires the qualified app-server 0.179.0");
    }
    const read = async () => {
      const result = await client.call("thread/read", { threadId, includeTurns: false });
      const thread = isObject(result) ? result.thread : null;
      if (
        !isObject(thread) ||
        thread.id !== threadId ||
        thread.parentThreadId != null ||
        !["cli", "vscode", "exec", "appServer"].includes(String(thread.source)) ||
        (thread.cwd !== cwd && thread.cwd !== nativeCwd) ||
        (thread.projectId !== null &&
          (typeof thread.projectId !== "string" || !CONVERSATION_ID.test(thread.projectId)))
      ) {
        throw new Error(`Codex did not confirm the exact root conversation ${threadId}`);
      }
      return thread;
    };
    const before = await read();
    if (before.cwd === nativeCwd) {
      return "unchanged";
    }
    if (!isObject(before.status) || before.status.type !== "idle") {
      return "deferred";
    }
    verifyBinding();
    await client.call("thread/settings/update", { threadId, cwd: nativeCwd });
    for (let attempt = 0; attempt < 20; attempt++) {
      // Readback can lag the successful settings response.
      // eslint-disable-next-line no-await-in-loop
      const after = await read();
      if (after.projectId !== before.projectId) {
        throw new Error(`Codex conversation ${threadId} changed projects during grouping`);
      }
      if (after.cwd === nativeCwd) {
        verifyBinding();
        return "set";
      }
      // eslint-disable-next-line no-await-in-loop
      await delay(100);
    }
    throw new Error(`Codex conversation ${threadId} did not confirm its grouping directory`);
  });
}

export function codexThreadGrouping(socket: string, target: Target, verifyBinding: () => void) {
  return groupCodexThread(codexProxy, 15000, socket, target, verifyBinding);
}
