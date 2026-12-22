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
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext } from "vitest";

import workspacePackage from "../package.json" with { type: "json" };
import { runCheck } from "./check.ts";
import {
  coordinationCli,
  deliveryCli,
  installedCli,
  installedMessaging,
  kitCommands,
  kitProblems,
  kitVersions,
} from "./installed-kits.ts";
import {
  operatorMessageId,
  orientationId,
  orientationKey,
  queueOrientation,
} from "./session-instructions.ts";
import { runSessionCommand, wakeServer } from "./sessions.ts";
import { command } from "./testing/command.ts";
import { coordinationKit, crew, type FixtureState } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";
import type { Harness, Ports } from "./types.ts";
import { ConfigMissing } from "./workspace-settings.ts";

const check = command(runCheck, "check");
const sessions = command(runSessionCommand);

function workspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".workspace-kit") };
}

const ID = "12345678-1234-1234-1234-123456789abc";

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
      [["start", "app"], "start needs --harness claude, codex, mistral, pi or pi-roam", "start"],
      [["start", "--harness", "claude", "--all"], "Unknown option --all for start", "start"],
      [
        ["start", "--harness", "claude", "--count", "0"],
        "--count must be a whole number from 1 to 99",
        "start",
      ],
      [["stop"], "stop needs a selection: stop NAME...|--crew C|--harness H|--all", "stop"],
      [
        ["stop", "--harness", "gemini"],
        "Unknown harness gemini: use claude, codex, mistral, pi or pi-roam",
        "stop",
      ],
      [
        ["project-check", "--project", "00000000-0000-4000-8000-000000000010"],
        "project-check needs a selection: project-check --project ID NAME...|--crew C|--all",
        "project-check",
      ],
      [["project-assign", "example"], "project-assign needs --project UUID", "project-assign"],
      [
        ["stop", "example", "--all"],
        "Select sessions by NAME, by --crew and --harness, or with --all",
        "stop",
      ],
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
  assert.match(top, /\n {2}help +Show the help of COMMAND/);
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
    for (const [command, all] of [
      ["check", []],
      ["status", []],
      ["start", ["--harness", "claude"]],
      ["stop", ["--all"]],
    ] as [string, string[]][]) {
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

test("the CLI refuses an unknown session or crew with exit 3", (t) => {
  const cli = fileURLToPath(new URL("./bin.ts", import.meta.url));
  const layout = workspace(t);
  const root = realpathSync(layout.root);
  const entry = installKit(layout.root);
  const ck = coordinationKit({ revision: 1, crews: [crew("example", { cwd: root })] });
  const { stdout } = ck(root, ["crew", "list"]);
  writeFileSync(entry, `console.log(${JSON.stringify(stdout)});\n`);
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 6 }));
  const session = { error: "unknown-session", session: "nobody" };
  const project = ["--project", "00000000-0000-4000-8000-000000000010"];
  for (const [args, refusal] of [
    [["check", "nobody"], session],
    [["status", "nobody"], session],
    [["instructions", "nobody"], session],
    [["stop", "nobody"], session],
    [["project-check", "nobody", ...project], session],
    [["status", "--crew", "nobody"], { error: "unknown-crew", crew: "nobody" }],
    [["start", "nobody", "--harness", "claude"], { error: "unknown-crew", crew: "nobody" }],
  ] as [string[], object][]) {
    const result = spawnSync(process.execPath, [cli, ...args, "--root", root], {
      encoding: "utf8",
    });
    assert.equal(result.status, 3, `${args.join(" ")} exits 3: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stderr), refusal);
  }
});

test("only Claude sessions get a wake server, which needs the installed CLI", (t) => {
  const layout = workspace(t);
  const session = { harness: "claude" as Harness, conversation: "registered-conversation" };
  const codex = { ...session, harness: "codex" as Harness };
  assert.equal(wakeServer(layout, true, codex), codex);
  assert.throws(() => wakeServer(layout, true, session), /Workspace Coordination Kit CLI/);
});

test("messaging discovers stable Coordination Kit CLIs in the declared peer range", (t) => {
  const layout = workspace(t);
  for (const version of ["27.0.0", "27.7.2"]) {
    const cli = installKit(layout.root, "coordination-kit", version);
    assert.deepEqual(installedMessaging(layout.root), {
      status: "available",
      cli,
      version,
    });
  }
  for (const version of ["26.0.0", "27.0.0-rc.1", "28.0.0", "027.0.0", "27"]) {
    installKit(layout.root, "coordination-kit", version);
    const messaging = installedMessaging(layout.root);
    assert.equal(messaging.status, "missing");
    assert.match(String(messaging.reason), /stable peer range >=27\.0\.0 <28\.0\.0/);
  }
  // The lookup applies the whole peer range, not only its major versions.
  const floor = { ...coordinationCli, range: ">=24.4.0 <25.0.0" };
  for (const [version, status] of [
    ["24.3.9", "missing"],
    ["24.4.0", "available"],
    ["24.4.2", "available"],
  ]) {
    installKit(layout.root, "coordination-kit", version);
    assert.equal(installedCli(layout.root, floor).status, status, version);
  }
});

test("an install whose package.json exists but cannot be read is unreadable, not missing", (t) => {
  const { root } = workspace(t);
  const missing = kitVersions(root);
  assert.deepEqual(missing.unreadable, {});
  assert.equal(installedMessaging(root).status, "missing");

  installKit(root);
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

test("check validates configuration and kit installs without inspecting sessions", async (t) => {
  const layout = workspace(t);
  const { root } = layout;
  const write = (value: unknown) =>
    writeFileSync(join(root, "workspace-kit.json"), JSON.stringify(value));
  installKit(layout.root);
  installKit(root, "workspace-kit", "0.5.1");
  let report: any;
  const dkCalls: string[][] = [];
  let deliveryProblems: unknown[] = [];
  const state: FixtureState = {
    revision: 1,
    crews: [crew("example/ops", { cwd: root }, { conversation: ID })],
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
  assert.equal(report.schema, 3);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.ok, false);
  assert.equal(report.kits.installed.coordinationKit, "27.0.0");
  assert.equal(report.kits.installed.deliveryKit, null);
  assert.equal(report.kits.installed.workspaceKit, "0.5.1");

  for (const version of ["26.0.0", "28.0.0"]) {
    installKit(root, "delivery-kit", version);
    check(ports, args);
    assert.deepEqual(report.problems, [
      {
        code: "kit-peer-range",
        message: `Workspace Delivery Kit ${version} is outside the peer range >=27.0.0 <28.0.0`,
      },
    ]);
  }
  installKit(root, "delivery-kit", "27.0.0");
  dkCalls.length = 0;
  assert.equal(check(ports, args), 0);
  assert.deepEqual(dkCalls, [["check", "--root", root]]);
  assert.deepEqual(report, {
    schema: 3,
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

  // Only the crews of the selected sessions need their directory.
  write({ schema: 6 });
  const missing = join(root, "tech");
  state.crews.push(crew("example/tech", { cwd: missing }));
  check(ports, args);
  assert.deepEqual(report.problems, [
    {
      code: "working-directory-missing",
      message: `example/tech: working directory missing: ${missing}`,
      subject: "example/tech",
    },
  ]);
  check(ports, [...args, "example-ops"]);
  assert.deepEqual(report.problems, []);
  state.crews.splice(1);

  write({ deliveryStartup: "coordinator" });
  check(ports, args);
  const [invalid] = report.problems as { code: string; message: string }[];
  assert.equal(invalid?.code, "settings-invalid");
  assert.match(String(invalid?.message), /schema must be 6/);
  assert.equal(report.delivery.managed, null);

  write({ schema: 6, delivery: { managed: true } });
  // Coordination Kit's problems and warnings keep their own codes, path and line.
  const missingDirectory = {
    code: "work-dir-missing",
    message: "does not exist",
    path: "docs/work",
    line: 3,
    subject: "example",
  };
  const deprecated = {
    code: "config-deprecated",
    message: "fixture is deprecated",
    path: "coordination-kit.json",
  };
  state.problems = [missingDirectory];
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
      code: "work-dir-missing",
      message: "does not exist",
      subject: "example",
      path: "docs/work",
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
    ["work-dir-missing"],
  );

  // check reads no Coordination Kit store, so a stale wake server or an unreadable store is not
  // its problem.
  state.problems = [];
  state.warnings = [];
  state.coordination = {
    store: { status: "unavailable", reason: "store-unreadable" },
    staleServers: [{ session: "example-ops", crew: "example/ops" }],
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
  installKit(layout.root);
  let output: any;
  let runnerFields = true;
  let notify: unknown = ["games-workspace", "example/ops"];
  const pushSha = "a".repeat(40);
  const lastDeployedSha = "b".repeat(40);
  const calls: string[][] = [];
  const ckState: FixtureState = {
    revision: 1,
    codexControlSocket: "/run/codex.sock",
    crews: [crew("example/ops", { cwd: root }, { conversation: ID })],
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
  assert.equal(output.crewCheck.ok, true);
  const runner = {
    status: "running",
    runnerLockHeld: true,
    loopLockHeld: true,
    idle: true,
    notify: ["games-workspace", "example/ops"],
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

  // Coordination Kit lists the session's wake server as stale; the counts are unchanged.
  ckState.coordination = {
    staleServers: [{ session: "example-ops", crew: "example/ops" }],
  };
  assert.equal(await sessions(ports, ["status", "--root", root]), 0);
  assert.deepEqual(output.problems, [
    {
      code: "wake-server-stale",
      message:
        "example-ops: the wake server runs a Coordination Kit that is no longer installed; " +
        "reconnect /mcp in the session, or run workspace-kit stop example-ops, " +
        "then workspace-kit start example/ops --harness codex",
      subject: "example-ops",
    },
  ]);
  assert.deepEqual(output.coordination.crews, {
    "example/ops": { pendingQuestions: 0, activeHolds: 0, unread: 0 },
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

test("the wake server runs the exact installed CLI for the workspace root", (t) => {
  const layout = workspace(t);
  const cli = installKit(layout.root);
  const session = { harness: "claude" as Harness, conversation: "registered-conversation" };
  const server = "coordination-kit";
  const ready = wakeServer(layout, true, session);
  assert.deepEqual(JSON.parse(readFileSync(String(ready.channelConfig), "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [cli, "--root", layout.root, "wake", "serve"],
      },
    },
  });
  assert.deepEqual(wakeServer(layout, false, session), ready);
  // A launch replaces the configuration of an earlier release, and a report leaves it.
  const path = String(ready.channelConfig);
  const direct = readFileSync(path, "utf8");
  const moving = { ...session, launchCwd: layout.root };
  wakeServer(layout, false, moving);
  assert.equal(readFileSync(path, "utf8"), direct);
  wakeServer(layout, true, moving);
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
  wakeServer(layout, true, session);
  assert.equal(readFileSync(path, "utf8"), direct);
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => wakeServer(layout, true, session), /not an owned regular file/);
});

test("orientation reports sender verification independently of its wake outcome", (t) => {
  const layout = workspace(t);
  const session = {
    name: "recipient",
    harness: "claude" as Harness,
    conversation: "recipient-id",
  };
  const body = "Orientation fixture";
  const instructions = {
    path: join(layout.root, "instructions.md"),
    hash: createHash("sha256").update(body).digest("hex"),
  };
  writeFileSync(instructions.path, body);
  const id = orientationId(session, instructions);
  const receipt = (senderVerification: string) => ({
    message: { state: "sent", senderVerification },
    wake: { status: "refused" },
  });
  const ports: Ports = {
    ck: (root, args) => {
      assert.equal(root, layout.root);
      assert.deepEqual(args, [
        "msg",
        "send",
        "--session",
        session.name,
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
    wake: "refused",
    handling: "unverified",
  });
});

test("orientation IDs are the message IDs Coordination Kit gives operator keys", () => {
  // Observed from Coordination Kit msg send --key at a plain shell.
  assert.equal(
    operatorMessageId("5e0c2b44-0000-5000-8000-000000000000"),
    "3f78f250-8bde-598f-8bc0-b759c20a2e88",
  );
});

test("Mistral startup orientation reports manual collection after an exact pending store receipt", () => {
  const session = {
    name: "kit",
    harness: "mistral" as const,
    conversation: ID,
  };
  const instructions = { path: "/workspace/brief", hash: "fixture" };
  const messageId = orientationId(session, instructions);
  const receipt = {
    id: messageId,
    to: "kit",
    state: "sent",
    senderVerification: "verified",
  };
  const result = (message: unknown, wake = "refused") =>
    queueOrientation(
      { ck: () => ({ status: 0, stdout: JSON.stringify({ message, wake: { status: wake } }) }) },
      "/workspace",
      session,
      instructions,
    );
  const sent = result(receipt);
  assert.equal(sent.state, "sent");
  assert.equal(sent.wake, "refused");
  assert.equal(sent.id, messageId);
  assert.equal(sent.senderVerification, "verified");
  assert.match(sent.nextAction ?? "", /msg inbox from the verified Mistral session/);
  assert.equal(result(receipt, "accepted").nextAction, undefined);
  assert.equal(result({ ...receipt, state: "closed" }).nextAction, undefined);
  for (const malformed of [
    { ...receipt, id: "other" },
    { ...receipt, state: "unknown" },
  ]) {
    const unavailable = result(malformed);
    assert.equal(unavailable.state, "unavailable");
    assert.match(unavailable.nextAction!, /msg show/);
  }
});

test("the installed kits give one line each with their exact command", (t) => {
  const { root } = workspace(t);
  const cli = installKit(root);
  assert.deepEqual(kitCommands(root), [
    `Coordination Kit, messages, questions and work items: node '${cli}' --root '${root}' help`,
  ]);
});
