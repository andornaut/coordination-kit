// Scripted Delivery Kit replies about the workspace's runner.
import assert from "node:assert/strict";

import type { Env } from "../types.ts";

const NATIVE_ENV = {
  CLAUDE_CODE_SESSION_ID: "fixture-claude",
  CODEX_THREAD_ID: "fixture-codex",
};
export const STOPPED = {
  runner: {
    status: "not running",
    runnerLockHeld: false,
    loopLockHeld: false,
    identity: null,
  },
};
export const RUNNER = {
  status: "running",
  runnerLockHeld: true,
  loopLockHeld: true,
  identity: { pid: 5151 },
  identityStatus: "current",
};
export const RUNNING = { runner: RUNNER };
export const START_RECEIPT = { schema: 1, started: true, method: "spawn", pid: 5151 };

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
