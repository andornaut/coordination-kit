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
import { installedMessaging, roleTools } from "../scripts/role-tools.mjs";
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
  assert.throws(
    () => readWorkspaceSettings(root),
    /rename to workspace-kit\.json/,
  );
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
    await assert.rejects(sessions(ports, ["check", "--root", root]), match);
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
    sessions(ports, ["check"], owner),
    /owner interface has been retired/,
  );
  await assert.rejects(
    start(ports, [], owner),
    /owner interface has been retired/,
  );
});

test("the CLI rejects retired commands and runner process inspection", () => {
  const cli = fileURLToPath(new URL("../bin/workspace-kit.mjs", import.meta.url));
  for (const [args, error] of [
    [["plan"], /Unknown command: plan/],
    [["migrate-session-markers"], /Unknown command: migrate-session-markers/],
    [["check", "--runner-pid", "42"], /Unknown option '--runner-pid'/],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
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

function installMessagingFixture(layout, version = "18.0.0") {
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

test("messaging discovers stable Coordination Kit CLIs in the declared peer range", (t) => {
  const layout = workspace(t);
  for (const version of ["18.0.0", "18.1.2"]) {
    const cli = installMessagingFixture(layout, version);
    assert.deepEqual(installedMessaging(layout.root), {
      status: "available",
      cli,
      version,
    });
  }
  for (const version of ["17.0.2", "18.0.0-rc.1", "19.0.0", "018.0.0", "18"]) {
    installMessagingFixture(layout, version);
    const messaging = installedMessaging(layout.root);
    assert.equal(messaging.status, "missing");
    assert.match(messaging.reason, /stable peer range >=18\.0\.0 <19\.0\.0/);
  }
});

test("check reports installed kits and selected delivery without blocking sessions", async (t) => {
  const layout = workspace(t);
  const { root, varDir } = layout;
  mkdirSync(varDir);
  const write = (file, value) =>
    writeFileSync(join(root, file), JSON.stringify(value));
  write("coordination-kit.json", {
    schema: 1,
    timezone: "America/Toronto",
    wakeMinutes: [],
    apps: { example: { name: "Example", path: ".", roles: ["operator"] } },
    kits: {},
    sharedRoles: [],
  });
  write(".coordination-kit/registry.json", {
    schema: 1,
    revision: 1,
    updatedAt: "2026-12-13T00:00:00Z",
    harness: "codex",
    host: { root: ".", nativeProjectId: "fixture" },
    roles: {
      operator: {
        ownership: "active",
        worktree: ".",
        conversations: { codex: "12345678-1234-1234-1234-123456789abc" },
      },
    },
    operations: { example: { busOwner: "operator" } },
    transfers: [],
  });
  installMessagingFixture(layout, "18.0.0");
  mkdirSync(join(root, "node_modules/@andornaut/workspace-kit"));
  write("node_modules/@andornaut/workspace-kit/package.json", {
    name: "@andornaut/workspace-kit",
    version: "0.5.1",
  });
  let output;
  let observedApp = "example";
  let includeLegacyIdentity = false;
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const calls = [];
  const ports = {
    processes: () => [],
    panes: () => [],
    socketAvailable: async () => true,
    tools: (root, slot, contract) =>
      roleTools(root, slot, contract, {
        probe: () => ({ status: "available" }),
      }),
    output: (text) => (output = JSON.parse(text)),
    dk: (app, args) => {
      calls.push([app, args]);
      return {
        status: 0,
        stdout: JSON.stringify({
          appId: observedApp,
          status: "running",
          runner_lock_held: true,
          loop_lock_held: true,
          idle: true,
          drained: false,
          identity_status: "current",
          ...(includeLegacyIdentity
            ? { identity: { pid: 123, token: "fixture-token" } }
            : {}),
          provenance: {
            resident_status: "attested",
            resident: { version: "11.7.0" },
          },
          delivery: {
            push_sha: pushSha,
            ci: "success",
            deployment: "pending",
            last_deployed_sha: lastDeployedSha,
          },
        }),
      };
    },
  };
  const exitCode = process.exitCode;
  t.after(() => {
    process.exitCode = exitCode;
  });
  await sessions(ports, ["check", "--root", root]);
  assert.equal(process.exitCode, exitCode);
  assert.deepEqual(output.issues, []);
  assert.equal(Object.hasOwn(output, "runners"), false);
  assert.deepEqual(calls, []);
  assert.equal(output.kits.installed.coordinationKit, "18.0.0");
  assert.equal(output.kits.installed.deliveryKit, null);
  assert.equal(output.kits.installed.workspaceKit, "0.5.1");
  assert.equal(output.kits.deliveryKitOptional, true);
  assert.equal(
    output.slots[0].tools.launch.messaging.peerRange,
    output.kits.peerRanges.coordinationKit,
  );
  assert.equal(output.delivery.lanes[0].runner.status, "not-observed");

  const dependency = "node_modules/@andornaut/delivery-kit";
  mkdirSync(join(root, dependency), { recursive: true });
  write(`${dependency}/package.json`, {
    name: "@andornaut/delivery-kit",
    version: "12.0.0",
  });
  const path =
    "node_modules/@andornaut/workspace-kit/scripts/delivery-adapter.mjs";
  write("delivery-adapter.json", { schema: 1, path });
  write("workspace-kit.json", { deliveryStartup: { example: "coordinator" } });
  await sessions(ports, ["check", "--root", root]);
  assert.deepEqual(calls, [["example", ["status", "--app", "example"]]]);
  assert.equal(output.kits.installed.deliveryKit, "12.0.0");
  assert.deepEqual(output.delivery.adapter, { status: "configured", path });
  assert.deepEqual(output.delivery.lanes, [
    {
      app: "example",
      startup: "coordinator",
      selectedForStartup: true,
      installedDeliveryKit: "12.0.0",
      runner: {
        status: "running",
        runnerLockHeld: true,
        loopLockHeld: true,
        idle: true,
        drained: false,
        identityStatus: "current",
        deliveryKitVersion: "11.7.0",
        outcome: {
          pushSha,
          ci: "success",
          deployment: "pending",
          lastDeployedSha,
        },
      },
    },
  ]);

  const redacted = output.delivery.lanes[0].runner;
  includeLegacyIdentity = true;
  await sessions(ports, ["check", "--root", root]);
  assert.deepEqual(output.delivery.lanes[0].runner, redacted);

  observedApp = "wrong-app";
  await sessions(ports, ["check", "--root", root]);
  assert.deepEqual(output.delivery.lanes[0].runner, { status: "unavailable" });
  assert.deepEqual(output.issues, []);
  assert.equal(process.exitCode, exitCode);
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

test("start passes the registered role key to the nested session command", async (t) => {
  const layout = workspace(t);
  const registry = {
    revision: 4,
    harness: "codex",
    roles: {
      "workspace-coordinator": {},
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
