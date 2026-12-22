import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext } from "vitest";

import workspacePackage from "../package.json" with { type: "json" };
import { main as check } from "./check.ts";
import {
  coordinationCli,
  deliveryCli,
  installedCli,
  installedMessaging,
  kitProblems,
  kitVersions,
} from "./installed-kits.ts";
import {
  operatorMessageId,
  orientationId,
  orientationKey,
  queueOrientation,
} from "./session-instructions.ts";
import { main as sessions, roleChannel } from "./sessions.ts";
import { main as start } from "./start.ts";
import { coordinationKit, type FixtureState, roleEntry } from "./testing/coordination-kit.ts";
import type {
  Harness,
  Layout,
  Pane,
  Ports,
  ProcessInfo,
  ResolvedRequest,
  Session,
} from "./types.ts";
import { ConfigMissing } from "./workspace-settings.ts";

function workspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".workspace-kit") };
}

/** For the tests that start many CLI processes, which a busy CI runner slows. */
const CLI_TIMEOUT_MS = 30000;

test("--version prints the package version, and --json adds the CLI digest", () => {
  const cli = fileURLToPath(new URL("./bin.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const plain = run("--version");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `${workspacePackage.version}\n`);
  const json = run("--version", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), {
    schema: 1,
    version: workspacePackage.version,
    distSha256: createHash("sha256").update(readFileSync(cli)).digest("hex"),
  });
});

test(
  "usage errors print the message and a help hint on stderr and exit 2",
  { timeout: CLI_TIMEOUT_MS },
  () => {
    const cli = fileURLToPath(new URL("./bin.ts", import.meta.url));
    for (const [args, message, command] of [
      [["bogus"], "Unknown command: bogus"],
      [["--bogus"], "Unknown option --bogus"],
      [["--root", "/nonexistent"], "Missing COMMAND"],
      [["start", "--bogus", "example"], "Unknown option --bogus for start", "start"],
      [
        ["--format", "text", "status"],
        "Unsupported --format text: only json is supported",
        "status",
      ],
      [["check", "--format=yaml"], "Unsupported --format yaml: only json is supported", "check"],
      [["start"], "start needs ADDRESS..., --all or --handoff ID", "start"],
      [["stop"], "stop needs ADDRESS... or --all", "stop"],
      [
        ["project-check", "--project", "00000000-0000-4000-8000-000000000010"],
        "project-check needs ADDRESS...",
        "project-check",
      ],
      [["project-assign", "example"], "project-assign needs --project UUID", "project-assign"],
      [["stop", "example", "--all"], "ADDRESS and --all cannot be combined", "stop"],
      [["status", "--all"], "Unknown option --all for status", "status"],
      [["help", "bogus"], "Unknown command: bogus"],
      [["help", "start", "stop"], "help takes at most one COMMAND", "help"],
      [["--version", "--root", "/x"], "Unknown option --root for --version"],
    ] as [string[], string, string?][]) {
      const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
      assert.equal(result.status, 2, args.join(" "));
      assert.equal(result.stdout, "");
      const help = command ? `${command} --help` : "--help";
      assert.equal(result.stderr, `workspace-kit: ${message}\nHint: run workspace-kit ${help}\n`);
    }
  },
);

test("help COMMAND prints the help that COMMAND --help prints", { timeout: CLI_TIMEOUT_MS }, () => {
  const cli = fileURLToPath(new URL("./bin.ts", import.meta.url));
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const top = run("--help");
  assert.match(top, /^Usage: workspace-kit /);
  assert.match(top, /\n {2}help \[COMMAND\] +Show the help of COMMAND/);
  assert.match(top, /\n {2}--format json +Output format/);
  assert.equal(run("help"), top);
  assert.equal(run(), top);
  assert.equal(run("--root", "/nonexistent", "-h"), top);
  for (const command of [
    "check",
    "status",
    "instructions",
    "start",
    "stop",
    "project-check",
    "project-assign",
  ]) {
    const help = run(command, "--help");
    assert.match(help, new RegExp(`^Usage: workspace-kit ${command}\\b`));
    assert.equal(run("help", command), help);
    assert.equal(run("--format", "json", "help", command), help);
    assert.equal(run("-h", command), help);
  }
  assert.match(run("help", "help"), /^Usage: workspace-kit help \[COMMAND\]/);
  assert.equal(run("help", "--help"), run("help", "help"));
});

test(
  "the CLI takes --root anywhere, then COORDINATION_KIT_ROOT, and exits 3 without workspace-kit.json",
  { timeout: CLI_TIMEOUT_MS },
  (t) => {
    const cli = fileURLToPath(new URL("./bin.ts", import.meta.url));
    const fromEnv = realpathSync(workspace(t).root);
    const fromFlag = realpathSync(workspace(t).root);
    for (const command of ["check", "status", "start", "stop"]) {
      // start and stop select every role with --all.
      const all = ["start", "stop"].includes(command) ? ["--all"] : [];
      for (const [args, expected] of [
        [[command], fromEnv],
        [[command, "--root", fromFlag], fromFlag],
        [["--root", fromFlag, command], fromFlag],
        [[`--root=${fromFlag}`, "--format", "json", command], fromFlag],
        [[command, "--format=json"], fromEnv],
      ] as [string[], string][]) {
        const result = spawnSync(process.execPath, [cli, ...args, ...all], {
          cwd: tmpdir(),
          encoding: "utf8",
          env: { ...process.env, COORDINATION_KIT_ROOT: fromEnv },
        });
        assert.equal(result.status, 3, `${command} exits 3`);
        assert.deepEqual(JSON.parse(result.stderr), {
          error: "config-missing",
          path: join(expected, "workspace-kit.json"),
        });
      }
    }
  },
);

test("the CLI refuses an unknown ADDRESS with exit 3", (t) => {
  const cli = fileURLToPath(new URL("./bin.ts", import.meta.url));
  const layout = workspace(t);
  const root = realpathSync(layout.root);
  const entry = installMessagingFixture(layout);
  const roleList = {
    schema: 1,
    revision: 1,
    root,
    stateDir: layout.stateDir,
    codexControlSocket: null,
    apps: [{ app: "example", path: root, branch: "main", short: "example", instructions: null }],
    roles: [roleEntry("operator", { app: "example", cwd: root })],
  };
  writeFileSync(entry, `console.log(${JSON.stringify(JSON.stringify(roleList))});\n`);
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 6 }));
  for (const command of ["check", "status", "instructions", "start", "stop", "project-check"]) {
    const project =
      command === "project-check" ? ["--project", "00000000-0000-4000-8000-000000000010"] : [];
    const result = spawnSync(
      process.execPath,
      [cli, command, "nobody", "--root", root, ...project],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 3, `${command} exits 3: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stderr), {
      error: "unknown-address",
      address: "nobody",
    });
  }
});

test("only Claude sessions get a wake channel, which needs the installed CLI", (t) => {
  const layout = workspace(t);
  const session = { harness: "claude" as Harness, id: "registered-conversation" };
  const codex = { ...session, harness: "codex" as Harness };
  assert.equal(roleChannel(layout, true, codex), codex);
  assert.throws(() => roleChannel(layout, true, session), /Workspace Coordination Kit CLI/);
});

function installMessagingFixture(layout: Pick<Layout, "root">, version = "24.6.0") {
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
  for (const version of ["24.6.0", "24.7.2"]) {
    const cli = installMessagingFixture(layout, version);
    assert.deepEqual(installedMessaging(layout.root), {
      status: "available",
      cli,
      version,
    });
  }
  for (const version of [
    "23.9.0",
    "24.0.0",
    "24.1.0",
    "24.1.9",
    "24.5.9",
    "24.6.0-rc.1",
    "25.0.0",
    "024.0.0",
    "24",
  ]) {
    installMessagingFixture(layout, version);
    const messaging = installedMessaging(layout.root);
    assert.equal(messaging.status, "missing");
    assert.match(String(messaging.reason), /stable peer range >=24\.6\.0 <25\.0\.0/);
  }
  // The lookup applies the whole peer range, not only its major versions.
  const floor = { ...coordinationCli, range: ">=24.4.0 <25.0.0" };
  for (const [version, status] of [
    ["24.3.9", "missing"],
    ["24.4.0", "available"],
    ["24.4.2", "available"],
  ]) {
    installMessagingFixture(layout, version);
    assert.equal(installedCli(layout.root, floor).status, status, version);
  }
});

test("an install whose package.json exists but cannot be read is unreadable, not missing", (t) => {
  const { root } = workspace(t);
  const missing = kitVersions(root);
  assert.deepEqual(missing.unreadable, {});
  assert.equal(installedMessaging(root).status, "missing");

  installMessagingFixture({ root });
  const metadata = join(root, "node_modules/@andornaut/coordination-kit/package.json");
  writeFileSync(metadata, "{");
  // A directory in place of package.json cannot be read as a file.
  mkdirSync(join(root, "node_modules/@andornaut/delivery-kit/package.json"), { recursive: true });
  const kits = kitVersions(root);
  assert.equal(kits.installed.coordinationKit, null);
  assert.equal(kits.installed.deliveryKit, null);
  assert.match(String(kits.unreadable.coordinationKit), /package\.json: invalid JSON: /);
  assert.equal(
    kits.unreadable.deliveryKit,
    `${join(root, "node_modules/@andornaut/delivery-kit/package.json")}: EISDIR`,
  );
  assert.equal(kits.unreadable.workspaceKit, undefined);
  assert.deepEqual(kitProblems(kits), [
    { code: "kit-missing", message: "Workspace Kit is not installed at the workspace root" },
    {
      code: "kit-unreadable",
      message: `Workspace Coordination Kit install unreadable: ${kits.unreadable.coordinationKit}`,
    },
    {
      code: "kit-unreadable",
      message: `Workspace Delivery Kit install unreadable: ${kits.unreadable.deliveryKit}`,
    },
  ]);
  assert.deepEqual(installedMessaging(root), {
    status: "unreadable",
    reason: `Workspace Coordination Kit install unreadable: ${kits.unreadable.coordinationKit}`,
  });
  assert.equal(installedCli(root, deliveryCli).status, "unreadable");

  writeFileSync(metadata, JSON.stringify({ name: "other", version: "20.3.2" }));
  assert.equal(
    kitVersions(root).unreadable.coordinationKit,
    `${metadata}: not @andornaut/coordination-kit package metadata with a version`,
  );
});

function installPackage(root: string, name: string, version: string) {
  const dependency = join(root, "node_modules", name);
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, "package.json"), JSON.stringify({ name, version }));
}

test("check validates configuration and kit installs without inspecting sessions", async (t) => {
  const layout = workspace(t);
  const { root } = layout;
  const write = (value: unknown) =>
    writeFileSync(join(root, "workspace-kit.json"), JSON.stringify(value));
  installMessagingFixture(layout, "24.6.0");
  installPackage(root, "@andornaut/workspace-kit", "0.5.1");
  let report: any;
  const dkCalls: string[][] = [];
  let deliveryProblems: unknown[] = [];
  const state = {
    revision: 1,
    roles: [roleEntry("operator", { app: "example", cwd: root })],
    problems: [] as unknown[],
    warnings: [] as unknown[],
    coordination: {} as { store?: unknown; staleChannels?: unknown[] },
  };
  const ck = coordinationKit(state);
  const ports: Ports = {
    ck,
    processes: () => assert.fail("check inspects no process"),
    panes: () => assert.fail("check inspects no pane"),
    output: (text) => (report = JSON.parse(text)),
    dk: (args) => {
      dkCalls.push(args);
      const ok = !deliveryProblems.length;
      return {
        status: ok ? 0 : 1,
        stdout: JSON.stringify({
          schema: 1,
          apps: [{ appId: "example", config: root, problems: deliveryProblems, warnings: [] }],
          ok,
          problems: [],
          warnings: [],
        }),
      };
    },
  };
  const args = ["--root", root];
  assert.throws(() => check(ports, args), ConfigMissing);

  write({ schema: 6, delivery: { managed: true } });
  assert.equal(check(ports, args), 1);
  assert.deepEqual(report.problems, [
    {
      code: "kit-missing",
      message: `Workspace Delivery Kit missing (peer range ${report.kits.peerRanges.deliveryKit})`,
    },
  ]);
  assert.equal(report.schema, 2);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.ok, false);
  assert.equal(report.kits.installed.coordinationKit, "24.6.0");
  assert.equal(report.kits.installed.deliveryKit, null);
  assert.equal(report.kits.installed.workspaceKit, "0.5.1");

  for (const version of ["23.0.0", "25.0.0"]) {
    installPackage(root, "@andornaut/delivery-kit", version);
    check(ports, args);
    assert.deepEqual(report.problems, [
      {
        code: "kit-peer-range",
        message: `Workspace Delivery Kit ${version} is outside the peer range >=24.0.0 <25.0.0`,
      },
    ]);
  }
  installPackage(root, "@andornaut/delivery-kit", "24.0.0");
  dkCalls.length = 0;
  assert.equal(check(ports, args), 0);
  assert.deepEqual(dkCalls, [["check", "--root", root]]);
  assert.deepEqual(report, {
    schema: 2,
    ok: true,
    revision: 1,
    kits: report.kits,
    coordination: { check: { schema: 1, apps: [], ok: true, problems: [], warnings: [] } },
    delivery: {
      managed: true,
      check: {
        schema: 1,
        apps: [{ appId: "example", config: root, problems: [], warnings: [] }],
        ok: true,
        problems: [],
        warnings: [],
      },
    },
    problems: [],
    warnings: [],
  });

  write({ schema: 6, delivery: { notify: ["nobody"] } });
  assert.equal(check(ports, args), 1);
  assert.deepEqual(report.problems, [
    {
      code: "notify-address-unknown",
      message: "Unknown address in delivery.notify: nobody",
      subject: "nobody",
    },
  ]);

  // The single-role app ID is example/tech's session name; example/tech has no working directory.
  write({ schema: 6 });
  const missing = join(root, "tech");
  state.roles.push(
    roleEntry("example/tech", { app: "example", role: "tech", cwd: missing }),
    roleEntry("example-tech", { short: "ops", cwd: root }),
  );
  check(ports, args);
  assert.deepEqual(report.problems, [
    {
      code: "session-name-collision",
      message: `example-tech and example/tech both use the tmux window codex-${basename(root)}:example-tech`,
      subject: "example/tech",
    },
    {
      code: "working-directory-missing",
      message: `example/tech: working directory missing: ${missing}`,
      subject: "example/tech",
    },
  ]);
  check(ports, [...args, "example-tech", "operator"]);
  assert.deepEqual(report.problems, []);
  state.roles.splice(1);

  write({ deliveryStartup: "coordinator" });
  check(ports, args);
  const [invalid] = report.problems as { code: string; message: string }[];
  assert.equal(invalid?.code, "settings-invalid");
  assert.match(String(invalid?.message), /schema must be 6/);
  assert.equal(report.delivery.managed, null);

  write({ schema: 6, delivery: { managed: true } });
  // Coordination Kit's problems and warnings keep their own codes, path and line.
  const brokenLink = {
    code: "broken-link",
    message: "links to missing.md",
    path: "docs/README.md",
    line: 3,
    subject: "example",
  };
  const deprecated = {
    code: "config-deprecated",
    message: "fixture is deprecated",
    path: "coordination-kit.json",
  };
  state.problems = [brokenLink];
  state.warnings = [deprecated];
  // Delivery Kit's problems keep their own codes, with the app as subject.
  const configInvalid = {
    code: "config-invalid",
    message: "/loadLimit: must be a number above 0; use pause to hold deliveries",
    path: join(root, "delivery-kit.json"),
  };
  deliveryProblems = [configInvalid];
  assert.equal(check(ports, args), 1);
  assert.equal(report.coordination.check.ok, false);
  assert.equal(report.delivery.check.ok, false);
  assert.deepEqual(report.problems, [
    {
      code: "broken-link",
      message: "links to missing.md",
      subject: "example",
      path: "docs/README.md",
      line: 3,
    },
    { ...configInvalid, subject: "example" },
  ]);
  assert.deepEqual(report.warnings, [deprecated]);

  // An unmanaged runner, such as in a sessions-only workspace with no delivery app, skips
  // Delivery Kit's check.
  write({ schema: 6 });
  dkCalls.length = 0;
  assert.equal(check(ports, args), 1);
  assert.deepEqual(dkCalls, []);
  assert.deepEqual(report.delivery, { managed: false, check: null });
  assert.deepEqual(
    report.problems.map(({ code }: { code: string }) => code),
    ["broken-link"],
  );

  // check reads no Coordination Kit store, so a stale wake channel or an unreadable store is not
  // its problem.
  state.problems = [];
  state.warnings = [];
  state.coordination = {
    store: { status: "unavailable", reason: "store-unreadable" },
    staleChannels: [{ role: "operator", wake: "w1", at: "2026-12-18T03:06:37.097Z" }],
  };
  assert.equal(check(ports, args), 0);
  assert.deepEqual(report.problems, []);
  assert.equal(
    ck.calls.some(({ args: ckArgs }) => ckArgs[0] === "status"),
    false,
  );
});

test("status reports the workspace's delivery runner and each app's last outcome", async (t) => {
  const layout = workspace(t);
  const { coordinationDir, root } = layout;
  mkdirSync(coordinationDir);
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 6, delivery: { managed: true } }),
  );
  installMessagingFixture(layout, "24.6.0");
  let output: any;
  let runnerFields = true;
  let notify: unknown = ["games-workspace", "example/tech"];
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const calls: string[][] = [];
  const ckState: FixtureState = {
    revision: 1,
    codexControlSocket: "/run/codex.sock",
    roles: [
      roleEntry("operator", {
        app: "example",
        conversations: { codex: "12345678-1234-1234-1234-123456789abc" },
        cwd: root,
      }),
    ],
  };
  const ports: Ports = {
    ck: coordinationKit(ckState),
    processes: () => [],
    panes: () => [],
    output: (text) => (output = JSON.parse(text)),
    dk: (args) => {
      calls.push(args);
      return {
        status: 0,
        stdout: JSON.stringify({
          schema: 1,
          runner: runnerFields
            ? {
                status: "running",
                runnerLockHeld: true,
                loopLockHeld: true,
                idle: true,
                identity: { pid: 123 },
                identityStatus: "current",
                notify,
                provenance: {
                  residentStatus: "attested",
                  resident: { version: "24.0.0" },
                },
              }
            : {},
          apps: [
            {
              appId: "example",
              delivery: {
                pushSha,
                ci: "success",
                deployment: "pending",
                lastDeployedSha,
              },
            },
          ],
        }),
      };
    },
  };
  assert.equal(await sessions(ports, ["status", "--root", root]), 0);
  assert.deepEqual(output.problems, []);
  assert.deepEqual(calls, [["status", "--root", root]]);
  assert.equal(output.roleCheck.passed, true);
  const runner = {
    status: "running",
    runnerLockHeld: true,
    loopLockHeld: true,
    idle: true,
    notify: ["games-workspace", "example/tech"],
    identityStatus: "current",
    deliveryKitVersion: "24.0.0",
  };
  assert.deepEqual(output.delivery, {
    managed: true,
    runner,
    apps: [
      {
        app: "example",
        deliveryMode: null,
        initialEnabled: null,
        desiredState: null,
        outcome: {
          pushSha,
          ci: "success",
          deployment: "pending",
          lastDeployedSha,
        },
      },
    ],
  });

  // A runner that is not current reports null notify; a malformed value is not passed on.
  for (const value of [null, "games-workspace", [1]]) {
    notify = value;
    // eslint-disable-next-line no-await-in-loop
    await sessions(ports, ["status", "--root", root]);
    assert.equal(output.delivery.runner.notify, null);
  }

  // Coordination Kit lists the role's wake channel as stale; the counts are unchanged.
  ckState.coordination = {
    staleChannels: [{ role: "operator", wake: "w1", at: "2026-12-18T03:06:37.097Z" }],
  };
  assert.equal(await sessions(ports, ["status", "--root", root]), 0);
  assert.deepEqual(output.problems, [
    {
      code: "wake-channel-stale",
      message:
        "operator: wake channel runs a Coordination Kit that is no longer installed; " +
        "reconnect /mcp or restart the session",
      subject: "operator",
    },
  ]);
  assert.deepEqual(output.coordination.roles, {
    operator: { pendingQuestions: 0, activeHolds: 0, unread: 0 },
  });
  delete ckState.coordination;

  runnerFields = false;
  assert.equal(await sessions(ports, ["status", "--root", root]), 0);
  assert.deepEqual(output.delivery.runner, {
    status: "unavailable",
    reason: "Delivery Kit status did not describe the runner",
  });
  assert.deepEqual(output.problems, [
    {
      code: "delivery-unavailable",
      message: "delivery-kit status unavailable: Delivery Kit status did not describe the runner",
    },
  ]);
});

test("the wake channel runs the exact installed CLI for the workspace root", (t) => {
  const layout = workspace(t);
  const cli = installMessagingFixture(layout);
  const session = { harness: "claude" as Harness, id: "registered-conversation" };
  const server = "coordination-kit";
  const ready = roleChannel(layout, true, session);
  assert.equal(ready.channelServer, server);
  assert.deepEqual(JSON.parse(readFileSync(String(ready.channelConfig), "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [cli, "--root", layout.root, "wake", "serve"],
      },
    },
  });
  assert.deepEqual(roleChannel(layout, false, session), ready);
  // A launch replaces the configuration of an earlier release, and a report leaves it.
  const path = String(ready.channelConfig);
  const direct = readFileSync(path, "utf8");
  const moving = { ...session, launchCwd: layout.root };
  roleChannel(layout, false, moving);
  assert.equal(readFileSync(path, "utf8"), direct);
  roleChannel(layout, true, moving);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [
          join(layout.root, "node_modules/@andornaut/workspace-kit/dist/cli.js"),
          "wake-filter",
          layout.root,
          process.execPath,
          cli,
          "--root",
          layout.root,
          "wake",
          "serve",
        ],
      },
    },
  });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  roleChannel(layout, true, session);
  assert.equal(readFileSync(path, "utf8"), direct);
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => roleChannel(layout, true, session), /not an owned regular file/);
});

test("orientation reports sender verification independently of its wake outcome", (t) => {
  const layout = workspace(t);
  const session = { role: "recipient", harness: "claude" as Harness, id: "recipient-id" };
  const body = "Orientation fixture";
  const instructions = {
    path: join(layout.root, "instructions.md"),
    hash: createHash("sha256").update(body).digest("hex"),
  };
  writeFileSync(instructions.path, body);
  const id = orientationId(session, instructions);
  const receipt = (senderVerification: string) => ({
    message: { state: "sent", senderVerification },
    wake: { status: "guarded" },
  });
  const ports: Ports = {
    ck: (root, args) => {
      assert.equal(root, layout.root);
      assert.deepEqual(args, [
        "msg",
        "send",
        "--to",
        session.role,
        "--key",
        orientationKey(session, instructions),
        "--body-file",
        instructions.path,
      ]);
      return { status: 0, stdout: JSON.stringify(receipt("unverified")) };
    },
  };
  const result = queueOrientation(ports, layout.root, session, instructions);
  assert.deepEqual(result, {
    id,
    state: "sent",
    senderVerification: "unverified",
    wake: "guarded",
    handling: "unverified",
  });
});

test("orientation IDs are the message IDs Coordination Kit gives operator keys", () => {
  // Observed from Coordination Kit 23.3.0 msg send --key at a plain shell.
  assert.equal(
    operatorMessageId("5e0c2b44-0000-5000-8000-000000000000"),
    "3f78f250-8bde-598f-8bc0-b759c20a2e88",
  );
});

test("start passes the registered role key to the nested session command", async (t) => {
  const layout = workspace(t);
  mkdirSync(layout.coordinationDir);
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
      readFile: () => JSON.stringify({ schema: 6 }),
      launchSessions: async (_ports: Ports, request: ResolvedRequest, revision?: number) => {
        assert.equal(revision, roles.revision);
        calls.push([request.command, ...request.addresses, request.root]);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: (text) => messages.push(text),
    },
    ["--all", "--root", layout.root],
  );
  assert.equal(exit, 0);
  assert.deepEqual(calls, [["start", "workspace-coordinator", layout.root]]);
  assert.deepEqual(JSON.parse(messages[0]!), {
    schema: 2,
    sessions: [{ role: "workspace-coordinator", state: "live" }],
    runner: null,
    wakes: { paused: false, resumed: false },
    skillSync: { updated: ["workspace-handoff"] },
    problems: [],
    warnings: [],
  });
});

test("completed Codex handoff relaunches its exact target once and preserves a correct frontend", async (t) => {
  const layout = workspace(t);
  const { root } = layout;
  const id = "12345678-1234-1234-1234-123456789abc";
  installMessagingFixture(layout, "24.6.0");
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 6, tmuxSessionSuffix: "fixture" }),
  );
  const state: FixtureState = {
    revision: 4,
    roles: [roleEntry("operator", { cwd: root, conversations: { codex: id } })],
    handoffs: {
      "ho-1": { state: "completed", to: "codex", roles: ["operator"], targets: { operator: id } },
    },
    codexControlSocket: "/tmp/control.sock",
  };
  const frontend: ProcessInfo = {
    pid: 42,
    harness: "codex",
    id,
    cwd: root,
    remoteRequested: false,
    mode: "auto",
  };
  const pane: Pane = {
    pane: "%1",
    session: "codex-fixture",
    name: "operator",
    frontends: [frontend],
  };
  let live = true;
  const calls: string[][] = [];
  const output: string[] = [];
  const ports: Ports = {
    ck: coordinationKit(state),
    processes: () => (live ? [frontend] : []),
    panes: () => [{ ...pane, frontends: live ? [frontend] : [], shell: !live }],
    tmux: (args) => {
      calls.push(args);
      if (args[0] === "if-shell") {
        live = false;
      }
      if (args[0] === "respawn-pane") {
        live = true;
        frontend.remoteRequested = true;
      }
      return "";
    },
    wakePaused: () => false,
    sleep: async () => {},
    startupWait: async () => {},
    codexThreadName: async () => "unchanged",
    output: (value) => output.push(value),
    dk: () => assert.fail("completed handoff leaves delivery alone"),
    setWakePaused: () => assert.fail("completed handoff leaves wake control alone"),
  };
  const args = ["--root", root, "--handoff", "ho-1"];
  frontend.id = undefined;
  assert.equal(await start(ports, args), 1);
  assert.match(output.at(-1)!, /Live pane identity is ambiguous/);
  Object.assign(frontend, { id });
  pane.name = "unrelated";
  assert.equal(await start(ports, args), 1);
  assert.match(output.at(-1)!, /outside its named pane/);
  pane.name = "operator";
  state.questions = [{ id: "q-operator-1", role: "operator", state: "pending" }];
  assert.equal(await start(ports, args), 1);
  assert.match(output.at(-1)!, /pending prompt/);
  assert.equal(calls.filter(([cmd]) => cmd === "if-shell").length, 0);
  state.questions = [];
  assert.equal(await start(ports, args), 0);
  const respawns = calls.filter(([cmd]) => cmd === "respawn-pane");
  assert.equal(respawns.length, 1);
  assert.match(respawns[0]!.at(-1)!, new RegExp(id));
  assert.equal(respawns[0]![3], "%1");
  assert.equal(respawns[0]![5], root);
  assert.equal(await start(ports, args), 0);
  assert.equal(calls.filter(([cmd]) => cmd === "respawn-pane").length, 1);
  state.roles![0]!.conversations.codex = "87654321-1234-1234-1234-123456789abc";
  assert.equal(await start(ports, args), 1);
  assert.match(output.at(-1)!, /no longer matches/);
  delete state.handoffs!["ho-1"]!.targets;
  await assert.rejects(start(ports, args), /no exact accepted target/);
});

test("a first Codex handoff target of a single-role app gets its plain name and workspace group", async (t) => {
  const layout = workspace(t);
  const { root } = layout;
  const id = "12345678-1234-1234-1234-123456789abc";
  const cwd = join(root, "faramir");
  mkdirSync(cwd);
  installMessagingFixture(layout, "24.6.0");
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 6, tmuxSessionSuffix: "fixture" }),
  );
  const frontend: ProcessInfo = {
    pid: 42,
    harness: "codex",
    id,
    cwd,
    remoteRequested: true,
    mode: "auto",
  };
  const named: string[] = [];
  const grouped: unknown[] = [];
  const ports: Ports = {
    ck: coordinationKit({
      revision: 4,
      roles: [
        roleEntry("faramir", {
          cwd,
          codexNativeCwd: root,
          claudeLaunchCwd: root,
          conversations: { codex: id },
        }),
      ],
      handoffs: {
        "ho-1": { state: "completed", to: "codex", roles: ["faramir"], targets: { faramir: id } },
      },
      codexControlSocket: "/tmp/control.sock",
    }),
    processes: () => [frontend],
    panes: () => [{ pane: "%1", session: "codex-fixture", name: "faramir", frontends: [frontend] }],
    tmux: () => "",
    wakePaused: () => false,
    sleep: async () => {},
    startupWait: async () => {},
    codexThreadName: async (_socket, _id, name) => {
      named.push(name);
      return "set";
    },
    codexThreadGrouping: async (_socket, target) => {
      grouped.push(target);
      return "set";
    },
    output: () => {},
  };
  assert.equal(await start(ports, ["--root", root, "--handoff", "ho-1"]), 0);
  assert.deepEqual(named, ["faramir"]);
  assert.deepEqual(grouped, [{ threadId: id, cwd, nativeCwd: root }]);
});

test("Mistral startup orientation reports manual collection after an exact pending store receipt", () => {
  const session = {
    role: "kit",
    harness: "mistral" as const,
    id: "12345678-1234-1234-1234-123456789abc",
  };
  const instructions = { path: "/workspace/brief", hash: "fixture" };
  const messageId = orientationId(session, instructions);
  const receipt = {
    id: messageId,
    to: session.role,
    state: "sent",
    senderVerification: "verified",
  };
  const result = (message: unknown, wake = "guarded") =>
    queueOrientation(
      { ck: () => ({ status: 0, stdout: JSON.stringify({ message, wake: { status: wake } }) }) },
      "/workspace",
      session,
      instructions,
    );
  const sent = result(receipt);
  assert.equal(sent.state, "sent");
  assert.equal(sent.wake, "guarded");
  assert.equal(sent.id, messageId);
  assert.equal(sent.senderVerification, "verified");
  assert.match(
    sent.nextAction ?? "",
    /coordination-kit msg inbox from the verified Mistral session/,
  );
  assert.equal(result(receipt, "accepted").nextAction, undefined);
  assert.equal(result({ ...receipt, state: "handled" }).nextAction, undefined);
  for (const malformed of [
    { ...receipt, id: "other" },
    { ...receipt, to: "other" },
    { ...receipt, state: "unknown" },
  ]) {
    const unavailable = result(malformed);
    assert.equal(unavailable.state, "unavailable");
    assert.match(unavailable.nextAction!, /msg show/);
  }
});
