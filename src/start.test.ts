import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { parseCommand } from "./command-line.ts";
import { normaliseRoleList, selectedRoles } from "./coordination-cli.ts";
import { assertNotifyAddresses, workspaceDk } from "./delivery-runner.ts";
import { launchSession } from "./sessions.ts";
import {
  blockedProblems,
  classifyPane,
  confirmChannelPrompts,
  main,
  reconcileRunner,
} from "./start.ts";
import {
  coordinationKit,
  failingRoleCheck,
  type FixtureState,
  roleEntry,
} from "./testing/coordination-kit.ts";
import type { Env, Handoff, Ports, ResolvedRequest, Session, Tmux } from "./types.ts";

const root = "/workspace";
const notify = ["games-workspace"];
const atRoot = ["--root", root];
const nativeEnv = {
  CLAUDE_CODE_SESSION_ID: "fixture-claude",
  CODEX_THREAD_ID: "fixture-codex",
};
const stopped = {
  runner: {
    status: "not running",
    runnerLockHeld: false,
    loopLockHeld: false,
    identity: null,
  },
};
const runner = {
  status: "running",
  runnerLockHeld: true,
  loopLockHeld: true,
  identity: { pid: 5151 },
  identityStatus: "current",
};
const running = { runner };
const receipt = { schema: 1, started: true, method: "spawn", pid: 5151 };

// A workspace at a scratch root, which also holds the Coordination Kit state.
function workspacePorts(t: TestContext, state: FixtureState) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-kit-start-")));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  return { root, ck: coordinationKit({ ...state, stateDir: root }) };
}

function runnerPorts(replies: unknown[]) {
  const calls: { args: string[]; env: Env | undefined }[] = [];
  return {
    calls,
    env: { ...nativeEnv, SSH_AUTH_SOCK: "/caller/socket", PATH: "/bin" },
    dk: (args: string[], env?: Env) => {
      calls.push({ args, env });
      assert.ok(replies.length, `unexpected Delivery Kit call: ${args.join(" ")}`);
      return { status: 0, stdout: JSON.stringify(replies.shift()) };
    },
  };
}

test("startup preserves busy and idle incumbents and never invokes runner controls", () => {
  for (const idle of [true, false]) {
    const ports = runnerPorts([{ runner: { ...runner, idle } }]);
    assert.deepEqual(reconcileRunner(ports, root, notify), {
      pid: 5151,
      action: "kept",
    });
    assert.deepEqual(
      ports.calls.map(({ args }) => args),
      [["status", ...atRoot]],
    );
  }
});

test("startup refuses ambiguous lock state before spawning", () => {
  for (const status of [
    { ...runner, identity: null },
    { ...runner, identityStatus: "unattested" },
    { ...runner, identityStatus: "stale", runnerLockHeld: false },
    { ...runner, loopLockHeld: false },
    { ...stopped.runner, loopLockHeld: undefined },
    { ...stopped.runner, status: "running" },
    // Delivery Kit reports status and no running boolean.
    { ...stopped.runner, status: undefined, running: false },
  ]) {
    const ports = runnerPorts([{ runner: status }]);
    assert.equal(reconcileRunner(ports, root, notify).action, "blocked");
    assert.equal(ports.calls.length, 1);
  }
});

test(
  "a missing runner starts once through Delivery Kit with notify, " +
    "without SSH_AUTH_SOCK or native identity",
  () => {
    const ports = runnerPorts([stopped, receipt, running]);
    assert.deepEqual(reconcileRunner(ports, root, notify), {
      pid: 5151,
      action: "started",
    });
    assert.deepEqual(
      ports.calls.map(({ args }) => args),
      [
        ["status", ...atRoot],
        ["runner", "start", ...atRoot, "--notify", "games-workspace"],
        ["status", ...atRoot],
      ],
    );
    for (const { env } of ports.calls) {
      assert.deepEqual(env, { PATH: "/bin" });
    }
    assert.deepEqual(ports.env, {
      ...nativeEnv,
      SSH_AUTH_SOCK: "/caller/socket",
      PATH: "/bin",
    });
  },
);

test("startup requires an exact receipt and the same running PID with both locks", () => {
  const scenarios: [unknown, unknown, RegExp][] = [
    [{ ...receipt, started: false }, running, /exact startup receipt/],
    [receipt, { apps: [] }, /did not describe the runner/],
    [receipt, { runner: { ...runner, identity: { pid: 5152 } } }, /PID differs/],
    [receipt, { runner: { ...runner, loopLockHeld: false } }, /loop lock/],
    [receipt, { runner: { ...runner, identityStatus: "unattested" } }, /identity is not current/],
  ];
  for (const [startReceipt, status, reason] of scenarios) {
    const ports = runnerPorts([stopped, startReceipt, status]);
    const result = reconcileRunner(ports, root, notify);
    assert.equal(result.action, "blocked");
    assert.match(String(result.reason), reason);
    assert.ok(ports.calls.length <= 3, "startup must never retry on ambiguity");
  }
});

test(
  "an unscoped start manages the one runner without SSH_AUTH_SOCK, " +
    "and start ADDRESS leaves it alone",
  async (t) => {
    const state = {
      revision: 4,
      roles: [
        roleEntry("maintainer", {
          app: "sample",
          conversations: { codex: codexId },
        }),
        roleEntry("external", {
          app: "other",
          conversations: { codex: codexId },
        }),
      ],
    };
    for (const selectedRole of [undefined, "maintainer"]) {
      const ports = runnerPorts([stopped, receipt, running]);
      const output: string[] = [];
      const workspace = workspacePorts(t, state);
      // eslint-disable-next-line no-await-in-loop
      const code = await main(
        {
          ...ports,
          ...workspace,
          readFile: () =>
            JSON.stringify({
              schema: 6,
              delivery: { managed: true, notify: ["sample"] },
            }),
          launchSessions: async (_ports, request) => {
            const [role] = request.addresses;
            if (selectedRole) {
              assert.equal(role, selectedRole);
            }
            assert.equal(request.command, "start");
            assert.equal(request.root, workspace.root);
            assert.equal(request.handoff, null);
            return [
              {
                role,
                state: role === "maintainer" ? "blocked" : "live",
              },
            ] as Session[];
          },
          output: (text) => output.push(text),
        },
        ["--root", workspace.root, ...(selectedRole ? [selectedRole] : ["--all"])],
      );
      assert.equal(code, 1, "blocked session remains visible");
      if (selectedRole) {
        assert.deepEqual(ports.calls, []);
        assert.equal(JSON.parse(output[0]!).runner, null);
        continue;
      }
      assert.deepEqual(
        ports.calls.map(({ args }) => args),
        [
          ["status", "--root", workspace.root],
          ["runner", "start", "--root", workspace.root, "--notify", "sample"],
          ["status", "--root", workspace.root],
        ],
      );
      for (const { env } of ports.calls) {
        assert.deepEqual(env, { PATH: "/bin" });
      }
      assert.deepEqual(JSON.parse(output[0]!).runner, {
        pid: 5151,
        action: "started",
      });
    }
  },
);

test("start takes positional addresses without duplicates", () => {
  assert.deepEqual(parseCommand(["start", "a", "b", "a", "--new"]).addresses, ["a", "b"]);
});

const claudeId = "12345678-1234-1234-1234-123456789abc";
const codexId = "abcdefab-1234-1234-1234-123456789abc";
const reportingRole = (role: string, harness: string) =>
  roleEntry(`reporting/${role}`, {
    app: "reporting",
    role,
    harness,
    conversations: { claude: claudeId, codex: codexId },
    cwd: "/reporting",
  });
const roleState = {
  revision: 3,
  roles: [
    roleEntry("coordinator", {
      harness: "claude",
      conversations: { claude: "c0000000-0000-0000-0000-000000000000" },
    }),
    reportingRole("operator", "claude"),
    reportingRole("reviewer", "codex"),
  ],
};
const roleList = normaliseRoleList({
  schema: 1,
  ...roleState,
  apps: [
    { app: "coordinator", path: "/", branch: "main", short: "coordinator", instructions: null },
    {
      app: "reporting",
      path: "/reporting",
      branch: "main",
      short: "reporting",
      instructions: null,
    },
  ],
  root: "/",
  stateDir: "/.coordination-kit",
  codexControlSocket: null,
});
const dialog = (option = "❯ 1. I am using this for local development") =>
  [
    " WARNING: Loading development channels",
    "",
    " --dangerously-load-development-channels is for local channel development only.",
    "",
    " Channels: server:fixture-monitor",
    "",
    ` ${option}`,
    "   2. Exit",
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");

test("addresses select roles, an app selects all of its roles, unknown ones fail", () => {
  const select = (addresses: string[], handoff: Handoff | null = null) =>
    selectedRoles(roleList, { addresses, handoff });
  assert.deepEqual(select([]), ["coordinator", "reporting/operator", "reporting/reviewer"]);
  assert.deepEqual(select(["reporting/operator", "reporting/operator"]), ["reporting/operator"]);
  assert.deepEqual(select(["coordinator"]), ["coordinator"]);
  assert.deepEqual(select(["reporting", "reporting/operator"]), [
    "reporting/operator",
    "reporting/reviewer",
  ]);
  assert.throws(() => select(["nope"]), /Unknown ADDRESS nope/);
  // A handoff selects its roles, and ADDRESS must stay inside them.
  const handoff: Handoff = {
    id: "ho-1",
    state: "preparing",
    to: "codex",
    roles: ["reporting/operator", "reporting/reviewer"],
  };
  assert.deepEqual(select([], handoff), ["reporting/operator", "reporting/reviewer"]);
  assert.deepEqual(select(["reporting/operator"], handoff), ["reporting/operator"]);
  assert.deepEqual(select(["reporting"], handoff), ["reporting/operator", "reporting/reviewer"]);
  assert.throws(() => select(["coordinator"], handoff), /coordinator is not in handoff ho-1/);
});

const channel = "fixture-monitor";
const classifyDeliveryChannel = (text: string) => classifyPane(text, channel);

test("only the exact highlighted channel dialog is confirmable", () => {
  assert.equal(classifyDeliveryChannel(dialog()), "channels");
  assert.equal(
    classifyDeliveryChannel(dialog("  1. I am using this for local development")),
    "other-prompt",
  );
  assert.equal(
    classifyDeliveryChannel(dialog().replace("fixture-monitor", "other")),
    "other-prompt",
  );
  assert.equal(classifyDeliveryChannel(`${dialog()}\n> draft text`), "other-prompt");
  assert.equal(
    classifyDeliveryChannel("Do you trust the files in this folder?\n❯ 1. Yes\n  2. No"),
    "trust",
  );
  assert.equal(
    classifyDeliveryChannel(
      "WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept",
    ),
    "other-prompt",
  );
  assert.equal(classifyDeliveryChannel("Welcome back\n"), "none");
});

function fakeClock() {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => void (now += ms) };
}

test("channel confirmation sends one Enter and never answers other prompts", async () => {
  const sent: string[][] = [];
  const screens: Record<string, string[]> = {
    "%1": [dialog(), dialog(), "Welcome back"],
    "%2": ["Do you trust the files in this folder?\n❯ 1. Yes"],
    "%3": ["loading"],
  };
  const tmux = ((args: string[]) => {
    if (args[0] === "send-keys") {
      return void sent.push(args);
    }
    const queue = screens[String(args.at(-1))]!;
    return queue.length > 1 ? queue.shift() : queue[0];
  }) as Tmux;
  const results = await confirmChannelPrompts({ tmux, ...fakeClock() }, 5000, [
    { role: "a", pane: "%1", channel },
    { role: "b", pane: "%2", channel },
    { role: "c", pane: "%3", channel },
  ]);
  assert.deepEqual(sent, [["send-keys", "-t", "%1", "Enter"]]);
  const byRole = Object.fromEntries(results.map((r) => [r.role, r]));
  assert.equal(byRole.a?.result, "channel prompt confirmed");
  assert.match(String(byRole.b?.blocked), /Directory-trust/);
  assert.match(String(byRole.c?.blocked), /not observed/);
});

test("handoff preparation launches the target harness without runners or wakes", async (t) => {
  const requests: ResolvedRequest[] = [];
  const ports = workspacePorts(t, {
    ...roleState,
    handoffs: {
      "ho-1": { state: "preparing", to: "claude", roles: ["reporting/reviewer"] },
    },
  });
  const result = await main(
    {
      ...ports,
      readFile: () => JSON.stringify({ schema: 6, delivery: { managed: true } }),
      dk: () => assert.fail("held preparation contacted a runner"),
      launchSessions: async (_ports, request) => {
        requests.push(request);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: () => {},
    },
    ["--root", ports.root, "--handoff", "ho-1", "--new"],
  );
  assert.equal(result, 0);
  assert.equal(requests.length > 0, true);
  assert.deepEqual(
    requests.map((request) => request.addresses),
    [["reporting/reviewer"]],
  );
  for (const request of requests) {
    assert.deepEqual(request.handoff, {
      id: "ho-1",
      state: "preparing",
      to: "claude",
      roles: ["reporting/reviewer"],
    });
    assert.equal(request.newConversation, true);
  }
  assert.equal(
    ports.ck.calls.some(({ args }) => args[1] === "resume"),
    false,
  );
  assert.equal(
    ports.ck.calls.some(({ args }) => args.join(" ").startsWith("role check")),
    false,
    "handoff preparation skips the role check",
  );
});

test("start reports the fresh conversation of an unregistered handoff target", async (t) => {
  const ports = workspacePorts(t, {
    ...roleState,
    handoffs: { "ho-1": { state: "sent", to: "claude", roles: ["coordinator"] } },
  });
  const conversation = "0f0e0d0c-0b0a-4908-8706-050403020100";
  // No pane, so start does not wait for a channel prompt.
  const output: string[] = [];
  const result = await main(
    {
      ...ports,
      readFile: () => JSON.stringify({ schema: 6 }),
      launchSessions: async (_ports, request) => {
        return [
          {
            role: request.addresses[0],
            harness: "claude",
            id: conversation,
            registered: false,
            state: "missing",
            observedState: "unverified",
            action: "launch-requested",
            initialPrompt: "requested",
          },
        ] as Session[];
      },
      output: (text) => output.push(text),
    },
    ["--root", ports.root, "--handoff", "ho-1", "--new", "coordinator"],
  );
  assert.equal(result, 0);
  assert.deepEqual(JSON.parse(output[0]!).sessions, [
    {
      role: "coordinator",
      harness: "claude",
      state: "unverified",
      action: "launch-requested",
      initialPrompt: "requested",
      conversation,
      registered: false,
    },
  ]);
});

test("start launches only roles whose role check passes, one check per role", async (t) => {
  const ports = workspacePorts(t, roleState);
  const ck = failingRoleCheck(ports.ck, ["reporting/operator"]);
  const launched: (string | undefined)[] = [];
  const output: string[] = [];
  const code = await main(
    {
      ...ports,
      ck,
      readFile: () => JSON.stringify({ schema: 6 }),
      launchSessions: async (_ports, request) => {
        launched.push(request.addresses[0]);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: (text) => output.push(text),
    },
    ["--root", ports.root, "coordinator", "reporting/operator"],
  );
  assert.equal(code, 1);
  assert.deepEqual(ck.checks, [["coordinator"], ["reporting/operator"]]);
  assert.deepEqual(launched, ["coordinator"]);
  assert.deepEqual(JSON.parse(output[0]!).sessions, [
    { role: "coordinator", state: "live" },
    {
      role: "reporting/operator",
      state: "blocked",
      reason: "coordination-kit role check failed",
      roleCheck: {
        schema: 1,
        ok: false,
        problems: [
          {
            code: "codex-socket-unavailable",
            message: "reporting/operator: the Codex control socket does not answer",
            subject: "reporting/operator",
          },
        ],
        revision: 1,
        roles: [
          {
            address: "reporting/operator",
            harness: "codex",
            conversation: "reporting/operator",
            bound: true,
            exists: null,
            socket: false,
          },
        ],
        warnings: [],
      },
    },
  ]);
});

test("an unscoped start skips unbound roles and a selected one is blocked", async (t) => {
  const state = {
    ...roleState,
    roles: [...roleState.roles, roleEntry("unbound", { harness: "codex", conversations: {} })],
  };
  const launched: (string | undefined)[] = [];
  const output: string[] = [];
  const ports = {
    ...workspacePorts(t, state),
    readFile: () => JSON.stringify({ schema: 6 }),
    launchSessions: async (_ports: Ports, request: ResolvedRequest) => {
      launched.push(request.addresses[0]);
      if (request.addresses[0] === "unbound") {
        throw new Error("unbound: no registered codex conversation");
      }
      return [{ role: request.addresses[0], state: "live" }] as Session[];
    },
    output: (text: string) => output.push(text),
  };
  assert.equal(await main(ports, ["--all", "--root", ports.root]), 0);
  assert.equal(launched.includes("unbound"), false);
  assert.deepEqual(
    JSON.parse(output[0]!).sessions.find(({ role }: { role: string }) => role === "unbound"),
    { role: "unbound", harness: "codex", state: "unbound", action: "none" },
  );
  assert.equal(await main(ports, ["--root", ports.root, "unbound"]), 1);
  assert.equal(JSON.parse(output[1]!).sessions[0].state, "blocked");
});

test("start rejects an invalid workspace-kit.json before reconciling sessions or runners", async (t) => {
  const workspace = workspacePorts(t, roleState);
  await assert.rejects(
    main(
      {
        ...workspace,
        dk: () => assert.fail("start contacted Delivery Kit with invalid metadata"),
        readFile: () => JSON.stringify({ schema: 3 }),
        launchSessions: () => assert.fail("start used invalid metadata"),
      },
      ["--all", "--root", workspace.root],
    ),
    /schema must be 6/,
  );
});

test("Delivery Kit runs from the workspace root install and a missing install fails the call", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-kit-dk-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const dk = workspaceDk(dir, 30000);
  assert.throws(() => dk(["status"], {}), /Workspace Delivery Kit CLI missing/);
  const kit = join(dir, "node_modules/@andornaut/delivery-kit");
  mkdirSync(join(kit, "dist"), { recursive: true });
  writeFileSync(join(kit, "dist/cli.js"), "console.log(JSON.stringify(process.argv.slice(2)));");
  assert.throws(() => dk(["status"], {}), /Workspace Delivery Kit CLI missing/);
  writeFileSync(
    join(kit, "package.json"),
    JSON.stringify({
      name: "@andornaut/delivery-kit",
      version: "15.0.0",
      bin: { "delivery-kit": "dist/cli.js" },
    }),
  );
  const result = dk(["status", "--root", dir], {});
  assert.deepEqual(JSON.parse(String(result.stdout)), ["status", "--root", dir]);
});

test("delivery.notify entries must be role addresses or apps", () => {
  assertNotifyAddresses(roleList, ["coordinator", "reporting"]);
  assert.throws(
    () => assertNotifyAddresses(roleList, ["nobody"]),
    /Unknown address in delivery.notify: nobody/,
  );
});

test("start passes the role list revision on and a scoped start leaves the runner alone", async (t) => {
  const ports = workspacePorts(t, roleState);
  const revisions: (number | undefined)[] = [];
  const result = await main(
    {
      ...ports,
      readFile: () => JSON.stringify({ schema: 6, delivery: { managed: true } }),
      dk: () => assert.fail("a scoped start contacted the runner"),
      launchSessions: async ({ ck }, request, revision) => {
        assert.equal(ck, ports.ck);
        revisions.push(revision);
        return [{ role: request.addresses[0], state: "live" }] as Session[];
      },
      output: () => {},
    },
    ["--root", ports.root, "coordinator"],
  );
  assert.equal(result, 0);
  assert.deepEqual(revisions, [3]);
  assert.deepEqual(
    ports.ck.calls.map(({ args, root }) => [root, ...args]),
    [
      [ports.root, "role", "list"],
      [ports.root, "status"],
      [ports.root, "role", "check", "coordinator"],
    ],
  );
});

test("start syncs the managed skills first and a failed sync launches nothing", async (t) => {
  const ports = workspacePorts(t, roleState);
  const output: string[] = [];
  let launches = 0;
  const run = () =>
    main(
      {
        ...ports,
        readFile: () => JSON.stringify({ schema: 6 }),
        launchSessions: async (_ports, request) => {
          launches += 1;
          return [{ role: request.addresses[0], state: "live" }] as Session[];
        },
        output: (text) => output.push(text),
      },
      ["--root", ports.root, "coordinator"],
    );
  const report = (index: number) => JSON.parse(output[index]!) as Record<string, unknown>;
  const skill = join(ports.root, ".agents/skills/workspace-handoff/SKILL.md");
  assert.equal(await run(), 0);
  assert.deepEqual(report(0).skillSync, { updated: ["workspace-handoff"] });
  assert.ok(existsSync(skill));
  assert.equal(await run(), 0);
  assert.deepEqual(report(1).skillSync, { updated: [] });

  rmSync(skill);
  mkdirSync(skill);
  assert.equal(await run(), 1);
  assert.equal(launches, 2);
  assert.deepEqual(report(2), {
    schema: 2,
    sessions: [],
    runner: null,
    wakes: { paused: false, resumed: false },
    skillSync: null,
    problems: [{ code: "skills-install-failed", message: `${skill} is not a regular file` }],
    warnings: [],
  });
});

test("start names each Codex thread it launches or keeps, and a failure only adds a problem", async (t) => {
  const socket = "/run/codex/control.sock";
  const state = { ...roleState, codexControlSocket: socket };
  const named: string[][] = [];
  const naming: { failure?: Error } = {};
  const output: string[] = [];
  const ports = {
    ...workspacePorts(t, state),
    readFile: () => JSON.stringify({ schema: 6 }),
    launchSessions: async (_ports: Ports, request: ResolvedRequest) => {
      const role = String(request.addresses[0]);
      const codex = role === "reporting/reviewer";
      return [
        {
          role,
          harness: codex ? "codex" : "claude",
          id: codex ? codexId : claudeId,
          name: codex ? "reporting-reviewer" : "reporting-operator",
          title: codex ? "reporting-reviewer" : "reporting-operator",
          state: codex ? "live" : "missing",
          action: codex ? "preserved" : "launch-requested",
        },
      ] as Session[];
    },
    codexThreadName: async (socketArg: string, id: string, title: string) => {
      named.push([socketArg, id, title]);
      if (naming.failure) {
        throw naming.failure;
      }
      return "set" as const;
    },
    output: (text: string) => output.push(text),
  };
  const args = ["--root", ports.root, "reporting"];
  assert.equal(await main(ports, args), 0);
  assert.deepEqual(named, [[socket, codexId, "reporting-reviewer"]]);
  const report = JSON.parse(output[0]!);
  assert.deepEqual(
    report.sessions.map(({ nameStatus, role }: { nameStatus?: string; role: string }) => [
      role,
      nameStatus,
    ]),
    [
      ["reporting/operator", undefined],
      ["reporting/reviewer", "set"],
    ],
  );
  assert.deepEqual(report.problems, []);

  naming.failure = new Error("no answer from the Codex control socket within 15000 ms");
  assert.equal(await main(ports, args), 1);
  const failed = JSON.parse(output[1]!);
  assert.deepEqual(failed.sessions[1], {
    role: "reporting/reviewer",
    harness: "codex",
    state: "live",
    action: "preserved",
    nameStatus: "failed",
    nameReason: "no answer from the Codex control socket within 15000 ms",
  });
  assert.deepEqual(failed.problems, [
    {
      code: "codex-thread-name-failed",
      message:
        "reporting/reviewer: Codex thread name not set: " +
        "no answer from the Codex control socket within 15000 ms",
      subject: "reporting/reviewer",
    },
  ]);
});

test("an occupied title hook reports a problem and keeps every exact live frontend", async (t) => {
  const state = {
    revision: 4,
    roles: [
      roleEntry("first", { conversations: { codex: codexId } }),
      roleEntry("second", { conversations: { codex: "98765432-1234-1234-1234-123456789abc" } }),
    ],
    codexControlSocket: "/fixture/socket",
  };
  const workspace = workspacePorts(t, state);
  const seen: string[] = [];
  const writes: string[][] = [];
  const reports: string[] = [];
  const ports: Ports = {
    ...workspace,
    readFile: () => JSON.stringify({ schema: 6 }),
    launchSessions: async (_ports, request) => {
      const role = request.addresses[0]!;
      seen.push(role);
      const first = role === "first";
      const session: Session = {
        role,
        cwd: workspace.root,
        harness: "codex",
        id: codexId,
        mode: "auto",
        state: "live",
        pane: first ? "%1" : "%2",
        threadTitleConfigured: true,
        title: role,
      };
      return [
        launchSession(
          session,
          state.codexControlSocket,
          null,
          (args) => {
            writes.push(args);
            if (first && args[0] === "show-options" && args.at(-1) === "pane-title-changed[1000]") {
              return "occupied";
            }
            if (first && args[0] === "show-options" && args.at(-1) === "@codex_thread_short") {
              return "stale";
            }
            return "";
          },
          workspace.root,
        ),
      ];
    },
    codexThreadName: async () => "unchanged",
    output: (value) => reports.push(value),
  };
  assert.equal(await main(ports, ["--root", workspace.root, "first", "second"]), 1);
  assert.deepEqual(seen, ["first", "second"]);
  const report = JSON.parse(reports[0]!);
  assert.deepEqual(
    report.sessions.map((session: { state: string }) => session.state),
    ["live", "live"],
  );
  assert.deepEqual(
    report.problems.map((problem: { code: string }) => problem.code),
    ["codex-pane-hook-failed"],
  );
  assert.match(report.problems[0].message, /already occupied/);
  assert.ok(
    writes.some((args) => args[0] === "set-option" && args[3] === "%1" && args.at(-1) === ""),
  );
  assert.ok(writes.some((args) => args[0] === "set-hook" && args[3] === "%2"));
});

for (const harness of ["claude", "mistral"] as const) {
  test(`${harness} handoff startup carries the exact fresh target revision to the next selected role`, async (t) => {
    const state: FixtureState = {
      revision: 10,
      roles: [
        roleEntry("first", { harness: "codex", conversations: { codex: codexId } }),
        roleEntry("second", { harness: "codex", conversations: { codex: codexId } }),
      ],
      handoffs: { "ho-1": { state: "preparing", to: harness, roles: ["first", "second"] } },
    };
    const workspace = workspacePorts(t, state);
    const revisions: number[] = [];
    const output: string[] = [];
    const targets = [
      "12345678-1234-1234-1234-123456789abc",
      "98765432-1234-1234-1234-123456789abc",
    ];
    const code = await main(
      {
        ...workspace,
        readFile: () => JSON.stringify({ schema: 6 }),
        launchSessions: async (_ports, request, revision) => {
          revisions.push(revision!);
          const role = request.addresses[0]!;
          const fresh = targets[revisions.length - 1]!;
          const entry = state.roles!.find((r) => r.address === role)!;
          entry.conversations[harness] = fresh;
          if (harness === "claude") {
            entry.clearedFrom = [];
          }
          workspace.ck.state.revision = workspace.ck.state.revision! + 1;
          return [
            {
              role,
              harness,
              id: fresh,
              registered: true,
              state: "live",
              action: "launch-requested",
            },
          ] as Session[];
        },
        output: (text) => output.push(text),
        dk: () => assert.fail("handoff touched runner"),
      },
      ["--root", workspace.root, "--handoff", "ho-1", "--new"],
    );
    assert.equal(code, 0);
    assert.deepEqual(revisions, [10, 11]);
    assert.deepEqual(
      JSON.parse(output[0]!).sessions.map((session: { registered: boolean }) => session.registered),
      [true, true],
    );
  });
}

test("an inactive bound Vibe session reaches the exact resume planner with its revision", async (t) => {
  const conversation = "12345678-1234-1234-1234-123456789abc";
  const workspace = workspacePorts(t, {
    revision: 8,
    roles: [roleEntry("vibe", { harness: "mistral", conversations: { mistral: conversation } })],
  });
  const fact = {
    address: "vibe",
    harness: "mistral",
    conversation,
    bound: true,
    exists: null,
    socket: null,
  };
  const issue = {
    code: "conversation-unknown",
    message: "Conversation existence unknown",
    subject: "vibe",
  };
  const requests: { request: ResolvedRequest; revision: number | undefined }[] = [];
  const output: string[] = [];
  const instructions = { path: "/fixture", hash: "hash" };
  const orientation = {
    id: conversation,
    state: "sent",
    nextAction: "Run coordination-kit msg inbox",
  };
  const reason = "Vibe native session identity is unverified; preserve it";
  let observed = "live";
  const ports: Ports = {
    ...workspace,
    readFile: () => JSON.stringify({ schema: 6 }),
    ck: (root, args, env) =>
      args.join(" ") === "role check vibe"
        ? {
            status: 1,
            stdout: JSON.stringify({
              schema: 1,
              ok: false,
              revision: 8,
              roles: [fact],
              problems: [issue],
              warnings: [],
            }),
          }
        : workspace.ck(root, args, env),
    launchSessions: async (_ports, request, revision) => {
      requests.push({ request, revision });
      return [
        {
          role: "vibe",
          harness: "mistral",
          id: conversation,
          state: "dead",
          observedState: observed,
          action: "launch-requested",
          instructions,
          orientation,
          ...(observed === "blocked" ? { reason } : {}),
        },
      ] as Session[];
    },
    output: (text) => output.push(text),
  };
  const args = ["--root", workspace.root, "vibe"];
  const code = await main(ports, args);
  assert.equal(code, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.revision, 8);
  assert.deepEqual(requests[0]?.request.addresses, ["vibe"]);
  assert.equal(requests[0]?.request.newConversation, false);
  const report = JSON.parse(output[0]!);
  assert.equal(report.sessions[0].state, "live");
  assert.deepEqual(report.sessions[0].instructions, instructions);
  assert.deepEqual(report.sessions[0].orientation, orientation);
  observed = "blocked";
  assert.equal(await main(ports, args), 1);
  const failed = JSON.parse(output[1]!);
  assert.equal(failed.sessions[0].reason, reason);
  assert.equal(failed.problems[0].message, `vibe: ${reason}`);
});

test("a blocked session without a reason still gets one in its problem", () => {
  const [found] = blockedProblems([{ role: "app", state: "blocked" }], null);
  assert.equal(found!.message, "app: The session could not be verified. Inspect its pane");
});
