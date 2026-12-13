import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { withCoordinatorAdmission } from "../scripts/role-admission.mjs";
import { roleChannel } from "../scripts/sessions.mjs";
import { main as start } from "../scripts/start.mjs";
import { readWorkspaceSettings } from "../scripts/workspace-settings.mjs";

function workspace(test) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.after(() => rmSync(root, { recursive: true }));
  return { root, varDir: join(root, ".coordination-kit") };
}

test("the launcher requires migration of old workspace settings", (t) => {
  const { root } = workspace(t);
  writeFileSync(join(root, "app-coordinator.json"), "{}");
  assert.throws(() => readWorkspaceSettings(root), /rename to workspace-kit\.json/);
});

test("an old admission pin requires requalification", async (t) => {
  const { root, varDir } = workspace(t);
  mkdirSync(varDir);
  writeFileSync(join(varDir, "app-coordinator-admission.json"), "{}");
  await assert.rejects(
    withCoordinatorAdmission(root, () => assert.fail("admission was bypassed")),
    /Requalify the App Coordinator admission pin/,
  );
});

test("session launch without a configured channel does not consult the MCP launcher", (t) => {
  const layout = workspace(t);
  const slot = { harness: "claude", id: "registered-conversation" };
  assert.equal(roleChannel(layout, true, slot), slot);
  const codex = { ...slot, harness: "codex" };
  assert.equal(roleChannel(layout, true, codex, "workspace-monitor"), codex);
  assert.throws(
    () => roleChannel(layout, true, slot, "workspace-monitor"),
    /Workspace Coordination Kit CLI/,
  );
});

test("configured channel binds the exact installed CLI and registered conversation", (t) => {
  const layout = workspace(t);
  const dependency = join(
    layout.root,
    "node_modules/@andornaut/coordination-kit",
  );
  const cli = join(dependency, "lib/entry.mjs");
  mkdirSync(join(dependency, "lib"), { recursive: true });
  writeFileSync(cli, "");
  writeFileSync(
    join(dependency, "package.json"),
    JSON.stringify({
      name: "@andornaut/coordination-kit",
      version: "12.5.0",
      bin: { "coordination-kit": "lib/entry.mjs" },
      exports: { "./build/registry": "./lib/registry.mjs" },
    }),
  );
  const slot = { harness: "claude", id: "registered-conversation" };
  const server = "workspace-monitor";
  const ready = roleChannel(layout, true, slot, server);
  assert.equal(ready.channelServer, server);
  assert.deepEqual(JSON.parse(readFileSync(ready.channelConfig, "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [
          cli,
          "--root",
          layout.root,
          "claude",
          "channel",
          "--conversation",
          slot.id,
        ],
      },
    },
  });
  assert.deepEqual(roleChannel(layout, false, slot, server), ready);
  assert.throws(
    () => roleChannel(layout, true, slot, "another-server"),
    /not an exact owned match/,
  );
});

test("start passes the public role address to the nested session command", async (t) => {
  const layout = workspace(t);
  const registry = {
    revision: 4,
    harness: "codex",
    roles: {
      internal: { publicName: "workspace-coordinator" },
    },
  };
  const calls = [];
  const messages = [];
  const exit = await start(
    {
      loadLayout: () => ({ ...layout, config: { apps: {} } }),
      readRegistry: () => registry,
      readFile: () => "{}",
      sessions: ({ output }, args) => {
        calls.push(args);
        output(JSON.stringify({ slots: [{ role: args[2], state: "live" }] }));
      },
      output: (text) => messages.push(text),
    },
    ["--root", layout.root],
  );
  assert.equal(exit, 0);
  assert.deepEqual(calls, [
    ["resume", "--role", "workspace-coordinator", "--root", layout.root],
  ]);
  assert.match(messages[0], /^role workspace-coordinator\b/);
});
