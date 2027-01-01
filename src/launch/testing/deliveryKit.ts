// Scripted Delivery Kit replies about the workspace's runner.
import assert from "node:assert/strict";

import type { Env } from "../types.ts";

const NATIVE_ENV = {
  CLAUDE_CODE_SESSION_ID: "fixture-claude",
  CODEX_THREAD_ID: "fixture-codex",
};
export const STOPPED = { schema: 2, runner: { pid: null, running: false }, projects: [] };
export const RUNNING = { schema: 2, runner: { pid: 5151, running: true }, projects: [] };
export const START_RECEIPT = { schema: 2, pid: 5151, started: true, warnings: [] };

/** Ports whose Delivery Kit prints REPLIES in order. */
export function runnerPorts(replies: unknown[]) {
  const calls: { args: string[]; env: Env | undefined }[] = [];
  return {
    calls,
    env: { ...NATIVE_ENV, SSH_AUTH_SOCK: "/caller/socket", PATH: "/bin" },
    dk: (args: string[], env?: Env) => {
      calls.push({ args, env });
      assert.ok(replies.length, `unexpected Delivery Kit call: ${args.join(" ")}`);
      return { status: 0, stdout: JSON.stringify(replies.shift()) };
    },
  };
}
