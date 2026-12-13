import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  main as sessions,
  orientationId,
  queueOrientation,
  roleChannel,
} from "../scripts/sessions.mjs";
import { installedMessaging } from "../scripts/role-tools.mjs";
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

test("entry points refuse leftover admission pins before loading a workspace", async (t) => {
  const adapter = fileURLToPath(
    new URL("../scripts/delivery-adapter.mjs", import.meta.url),
  );
  const pins = [
    [
      "app-coordinator-admission.json",
      (path) => writeFileSync(path, "malformed"),
    ],
    ["workspace-kit-admission.json", (path) => symlinkSync("absent", path)],
    ["delivery-kit-admission.json", (path) => mkdirSync(path)],
  ];
  const ports = { loadLayout: () => assert.fail("workspace was loaded") };
  for (const [pin, create] of pins) {
    const { root, varDir } = workspace(t);
    mkdirSync(varDir);
    create(join(varDir, pin));
    const message = `Retired admission pin .coordination-kit/${pin}`;
    const match = (error) => error.message.includes(message);
    await assert.rejects(sessions(ports, ["plan", "--root", root]), match);
    await assert.rejects(start(ports, ["--root", root]), match);
    const result = spawnSync(
      process.execPath,
      [adapter, "--root", root, "workspace"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(message), result.stderr);
  }
});

test("an obsolete owner argument cannot fall through to ordinary launch", async () => {
  const ports = { loadLayout: () => assert.fail("workspace was loaded") };
  const owner = {};
  await assert.rejects(
    sessions(ports, ["plan"], owner),
    /owner interface has been retired/,
  );
  await assert.rejects(
    start(ports, [], owner),
    /owner interface has been retired/,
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

function installMessagingFixture(layout, version = "12.5.0") {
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
      version,
      bin: { "coordination-kit": "lib/entry.mjs" },
      exports: { "./build/registry": "./lib/registry.mjs" },
    }),
  );
  return cli;
}

test("messaging accepts stable Coordination Kit releases in both supported peer majors", (t) => {
  const layout = workspace(t);
  for (const version of ["13.2.1", "13.7.0", "14.0.0", "14.1.2"]) {
    const cli = installMessagingFixture(layout, version);
    assert.deepEqual(installedMessaging(layout.root), {
      status: "available",
      cli,
      version,
    });
  }
  for (const version of ["14.0.0-rc.1", "15.0.0", "14"]) {
    installMessagingFixture(layout, version);
    const messaging = installedMessaging(layout.root);
    assert.equal(messaging.status, "missing");
    assert.match(messaging.reason, /supported stable majors 3 through 14/);
  }
});

test("configured channel binds the exact installed CLI and registered conversation", (t) => {
  const layout = workspace(t);
  const cli = installMessagingFixture(layout);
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

test("orientation reports sender verification independently of its wake outcome", (t) => {
  const layout = workspace(t);
  const cli = installMessagingFixture(layout);
  const slot = { role: "recipient", harness: "claude", id: "recipient-id" };
  const body = "Orientation fixture";
  const brief = {
    path: join(layout.root, "brief.md"),
    hash: createHash("sha256").update(body).digest("hex"),
  };
  writeFileSync(brief.path, body);
  const id = orientationId(slot, brief);
  const receipt = (senderVerification) => ({
    message: { state: "sent", senderVerification },
    wake: { status: "guarded" },
  });
  const result = queueOrientation(layout.root, slot, brief, (args) => {
    assert.deepEqual(args, [
      cli,
      "--root",
      layout.root,
      "msg",
      "send",
      id,
      "--to",
      slot.role,
      "--body-file",
      brief.path,
    ]);
    return receipt("unverified");
  });
  assert.deepEqual(result, {
    id,
    state: "sent",
    senderVerification: "unverified",
    wake: "guarded",
    handling: "unverified",
  });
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
      sessions: ({ output }, args, retiredOwner, revision) => {
        assert.equal(retiredOwner, undefined);
        assert.equal(revision, registry.revision);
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
