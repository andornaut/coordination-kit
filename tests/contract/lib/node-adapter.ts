// Node adapter shape: `node dist/cli.js <group> <verb> --app <a>` with game-coordinator as the
// working directory and COORDINATION_KIT_ROOT. The CLI resolves coordination-kit.json and
// .coordination-kit/ itself. Cases are skipped until dist/cli.js exists.
//
// Test hooks the Node implementation must honour (environment overrides, never configuration):
// - CODEX_CONTROL_SOCKET and CLAUDE_AGENTS_COMMAND: adapter overrides.
// - PATH supplies a fake claude.
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { Command, Implementation } from "./implementation.ts";
import { KIT_ROOT, type Workspace } from "./workspace.ts";

const CLI = join(KIT_ROOT, "dist", "cli.js");

function env(ws: Workspace): Record<string, string> {
  return { ...ws.baseEnv(), COORDINATION_KIT_ROOT: ws.coordinator };
}

function command(ws: Workspace, words: string[]): Command {
  // Every command is a noun group and its verb.
  const verb = words.slice(0, 2);
  const rest = words.slice(2);
  const target = rest.includes("--app") ? [] : ["--app", ws.game];
  return {
    argv: [process.execPath, CLI, ...verb, ...target, ...rest],
    cwd: ws.coordinator,
    env: env(ws),
  };
}

export const nodeImplementation: Implementation = {
  name: "node",
  available: existsSync(CLI) ? true : "dist/cli.js is not built; Node cases are pending",
  help: (ws, word) => ({
    argv: [process.execPath, CLI, word],
    cwd: ws.coordinator,
    env: ws.baseEnv(),
  }),
  command,
  bare: (ws, words) => ({
    argv: [process.execPath, CLI, ...words],
    cwd: ws.coordinator,
    env: ws.baseEnv(),
  }),
  channel: (ws, conversation, args) => ({
    argv: [process.execPath, CLI, "wake", "channel", ...args],
    cwd: ws.coordinator,
    env: { ...env(ws), CLAUDE_CODE_SESSION_ID: conversation },
  }),
};
