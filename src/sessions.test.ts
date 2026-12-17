import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext } from "vitest";

import { installedMessaging, roleTools } from "./role-tools.ts";
import { orientationId, queueOrientation } from "./session-brief.ts";
import { main as sessions, roleChannel } from "./sessions.ts";
import { main as start } from "./start.ts";
import { coordinationKit, roleEntry } from "./testing/coordination-kit.ts";
import type { Harness, Layout, Ports, Request } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

function workspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const varDir = join(root, ".coordination-kit");
  return { root, varDir, stateDir: join(root, ".workspace-kit") };
}

test("the launcher requires migration of old workspace settings", (t) => {
  const { root } = workspace(t);
  writeFileSync(join(root, "app-coordinator.json"), "{}");
  assert.throws(() => readWorkspaceSettings(root), /rename to workspace-kit\.json/);
});

test("entry points refuse leftover admission pins before loading a workspace", async (t) => {
  const pins: [string, (path: string) => void][] = [
    ["app-coordinator-admission.json", (path) => writeFileSync(path, "malformed")],
    ["workspace-kit-admission.json", (path) => symlinkSync("absent", path)],
    ["delivery-kit-admission.json", (path) => mkdirSync(path)],
  ];
  const ports = { ck: () => assert.fail("workspace was loaded") };
  for (const [pin, create] of pins) {
    const { root, varDir } = workspace(t);
    mkdirSync(varDir);
    create(join(varDir, pin));
    const message = `Retired admission pin .coordination-kit/${pin}`;
    const match = (error: Error) => error.message.includes(message);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(sessions(ports, ["check", "--root", root]), match);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(start(ports, ["--root", root]), match);
  }
});

test("an obsolete owner argument cannot fall through to ordinary launch", async () => {
  const ports = { ck: () => assert.fail("workspace was loaded") };
  const owner = {};
  await assert.rejects(sessions(ports, ["check"], owner), /owner interface has been retired/);
  await assert.rejects(start(ports, [], owner), /owner interface has been retired/);
});

test("the CLI rejects retired commands and runner process inspection", () => {
  const cli = fileURLToPath(new URL("./bin.ts", import.meta.url));
  for (const [args, error] of [
    [["plan"], /Unknown command: plan/],
    [["migrate-session-markers"], /Unknown command: migrate-session-markers/],
    [["check", "--runner-pid", "42"], /Unknown option --runner-pid for check/],
    [["resume", "example"], /Unknown command: resume/],
    [["start", "--role", "example"], /Unknown option --role for start/],
    [["start", "example", "--held"], /Unknown option --held for start/],
  ] as [string[], RegExp][]) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
    });
    assert.equal(result.status, 2, "usage errors exit 2");
    assert.match(result.stderr, error);
  }
});

test("session launch without a configured channel does not consult the MCP launcher", (t) => {
  const layout = workspace(t);
  const session = { harness: "claude" as Harness, id: "registered-conversation" };
  assert.equal(roleChannel(layout, true, session), session);
  const codex = { ...session, harness: "codex" as Harness };
  assert.equal(roleChannel(layout, true, codex, "workspace-monitor"), codex);
  assert.throws(
    () => roleChannel(layout, true, session, "workspace-monitor"),
    /Workspace Coordination Kit CLI/,
  );
});

function installMessagingFixture(layout: Pick<Layout, "root">, version = "19.0.0") {
  const dependency = join(layout.root, "node_modules/@andornaut/coordination-kit");
  const cli = join(dependency, "lib/entry.mjs");
  mkdirSync(join(dependency, "lib"), { recursive: true });
  writeFileSync(cli, "");
  writeFileSync(
    join(dependency, "package.json"),
    JSON.stringify({
      name: "@andornaut/coordination-kit",
      version,
      bin: { "coordination-kit": "lib/entry.mjs" },
    }),
  );
  return cli;
}

test("messaging discovers stable Coordination Kit CLIs in the declared peer range", (t) => {
  const layout = workspace(t);
  for (const version of ["19.0.0", "19.1.2"]) {
    const cli = installMessagingFixture(layout, version);
    assert.deepEqual(installedMessaging(layout.root), {
      status: "available",
      cli,
      version,
    });
  }
  for (const version of ["18.0.0", "19.0.0-rc.1", "20.0.0", "019.0.0", "19"]) {
    installMessagingFixture(layout, version);
    const messaging = installedMessaging(layout.root);
    assert.equal(messaging.status, "missing");
    assert.match(String(messaging.reason), /stable peer range >=19\.0\.0 <20\.0\.0/);
  }
});

test("check reports installed kits and the workspace's delivery without blocking sessions", async (t) => {
  const layout = workspace(t);
  const { root, varDir } = layout;
  mkdirSync(varDir);
  const write = (file: string, value: unknown) =>
    writeFileSync(join(root, file), JSON.stringify(value));
  installMessagingFixture(layout, "19.0.0");
  mkdirSync(join(root, "node_modules/@andornaut/workspace-kit"));
  write("node_modules/@andornaut/workspace-kit/package.json", {
    name: "@andornaut/workspace-kit",
    version: "0.5.1",
  });
  let output: any;
  let includeLegacyIdentity = false;
  let runnerFields = true;
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const calls: string[][] = [];
  let checkProblems: string[] = [];
  const ports: Ports = {
    ck: coordinationKit({
      revision: 1,
      codexControlSocket: "/run/codex.sock",
      roles: [
        roleEntry("operator", {
          app: "example",
          conversations: { codex: "12345678-1234-1234-1234-123456789abc" },
          worktree: root,
          cwd: root,
        }),
      ],
    }),
    processes: () => [],
    panes: () => [],
    tools: (root, session, contract) =>
      roleTools(root, session, contract, {
        probe: () => ({ status: "available" }),
      }),
    output: (text) => (output = JSON.parse(text)),
    dk: (args) => {
      calls.push(args);
      if (args[0] === "check") {
        const ok = !checkProblems.length;
        return {
          status: ok ? 0 : 1,
          stdout: JSON.stringify({
            schema: 1,
            ok,
            apps: [{ appId: "example", config: root, problems: checkProblems }],
            problems: [],
          }),
        };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          schema: 1,
          runner: runnerFields
            ? {
                running: true,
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
                  resident: { version: "15.0.0" },
                },
              }
            : {},
          apps: [
            {
              appId: "example",
              delivery: {
                push_sha: pushSha,
                ci: "success",
                deployment: "pending",
                last_deployed_sha: lastDeployedSha,
              },
            },
          ],
        }),
      };
    },
  };
  const exitCode = process.exitCode;
  t.onTestFinished(() => {
    process.exitCode = exitCode;
  });
  await sessions(ports, ["check", "--root", root]);
  assert.equal(process.exitCode, 1);
  assert.deepEqual(output.issues, [
    `Workspace Delivery Kit missing (peer range ${output.kits.peerRanges.deliveryKit})`,
  ]);
  process.exitCode = exitCode;
  assert.equal(Object.hasOwn(output, "runner"), false);
  assert.equal(output.kits.installed.coordinationKit, "19.0.0");
  assert.equal(output.kits.installed.deliveryKit, null);
  assert.equal(output.kits.installed.workspaceKit, "0.5.1");
  assert.equal(
    output.sessions[0].tools.launch.messaging.peerRange,
    output.kits.peerRanges.coordinationKit,
  );
  assert.equal(output.roleCheck.passed, true);

  const dependency = "node_modules/@andornaut/delivery-kit";
  mkdirSync(join(root, dependency), { recursive: true });
  write(`${dependency}/package.json`, {
    name: "@andornaut/delivery-kit",
    version: "15.0.0",
  });
  write("workspace-kit.json", { deliveryStartup: "coordinator" });
  calls.length = 0;
  await sessions(ports, ["check", "--root", root]);
  assert.deepEqual(output.issues, []);
  assert.equal(process.exitCode, exitCode);
  assert.deepEqual(calls, [
    ["check", "--root", root],
    ["status", "--root", root],
  ]);
  assert.equal(output.kits.installed.deliveryKit, "15.0.0");
  const runner = {
    status: "running",
    runnerLockHeld: true,
    loopLockHeld: true,
    idle: true,
    drained: false,
    identityStatus: "current",
    deliveryKitVersion: "15.0.0",
  };
  assert.deepEqual(output.delivery, {
    startup: "coordinator",
    check: {
      schema: 1,
      ok: true,
      apps: [{ appId: "example", config: root, problems: [] }],
      problems: [],
    },
    runner,
    apps: [
      {
        app: "example",
        outcome: {
          pushSha,
          ci: "success",
          deployment: "pending",
          lastDeployedSha,
        },
      },
    ],
  });

  includeLegacyIdentity = true;
  await sessions(ports, ["check", "--root", root]);
  assert.deepEqual(output.delivery.runner, runner);

  runnerFields = false;
  await sessions(ports, ["check", "--root", root]);
  assert.deepEqual(output.delivery.runner, { status: "unavailable" });
  assert.deepEqual(output.issues, []);
  assert.equal(process.exitCode, exitCode);

  checkProblems = ["delivery-kit.json: schedule must be an object"];
  await sessions(ports, ["check", "--root", root]);
  assert.equal(output.delivery.check.ok, false);
  assert.deepEqual(output.issues, ["delivery-kit check reported problems"]);
  assert.equal(process.exitCode, 1);
});

test("configured channel binds the exact installed CLI and registered conversation", (t) => {
  const layout = workspace(t);
  const cli = installMessagingFixture(layout);
  const session = { harness: "claude" as Harness, id: "registered-conversation" };
  const server = "workspace-monitor";
  const ready = roleChannel(layout, true, session, server);
  assert.equal(ready.channelServer, server);
  assert.deepEqual(JSON.parse(readFileSync(String(ready.channelConfig), "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [cli, "--root", layout.root, "wake", "channel", "--conversation", session.id],
      },
    },
  });
  assert.deepEqual(roleChannel(layout, false, session, server), ready);
  assert.throws(
    () => roleChannel(layout, true, session, "another-server"),
    /not an exact owned match/,
  );
});

test("orientation reports sender verification independently of its wake outcome", (t) => {
  const layout = workspace(t);
  const cli = installMessagingFixture(layout);
  const session = { role: "recipient", harness: "claude" as Harness, id: "recipient-id" };
  const body = "Orientation fixture";
  const brief = {
    path: join(layout.root, "brief.md"),
    hash: createHash("sha256").update(body).digest("hex"),
  };
  writeFileSync(brief.path, body);
  const id = orientationId(session, brief);
  const receipt = (senderVerification: string) => ({
    message: { state: "sent", senderVerification },
    wake: { status: "guarded" },
  });
  const result = queueOrientation(layout.root, session, brief, (args: string[]) => {
    assert.deepEqual(args, [
      cli,
      "--root",
      layout.root,
      "msg",
      "send",
      id,
      "--to",
      session.role,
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
  mkdirSync(layout.varDir);
  const roles = {
    revision: 4,
    roles: [
      roleEntry("workspace-coordinator", {
        conversations: { codex: "12345678-1234-1234-1234-123456789abc" },
      }),
    ],
  };
  const calls: unknown[][] = [];
  const messages: string[] = [];
  const exit = await start(
    {
      ck: coordinationKit(roles),
      readFile: () => "{}",
      sessions: ({ output }: Ports, request: Request, revision?: number) => {
        assert.equal(revision, roles.revision);
        calls.push([request.command, ...request.addresses, request.root]);
        output!(
          JSON.stringify({
            sessions: [{ role: request.addresses[0], state: "live" }],
          }),
        );
      },
      output: (text) => messages.push(text),
    },
    ["--root", layout.root],
  );
  assert.equal(exit, 0);
  assert.deepEqual(calls, [["launch", "workspace-coordinator", layout.root]]);
  assert.deepEqual(JSON.parse(messages[0]!), {
    sessions: [{ role: "workspace-coordinator", state: "live" }],
    runner: null,
    wakes: { paused: false, resumed: false },
  });
});
