import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  controlSocket,
  inspectPanes,
  main,
  queueOrientation,
  roleChannel,
  processes,
  resumeLock,
  resumeSlot,
  runnerSocket,
  sortWindows,
} from "../scripts/sessions.mjs";

const id = "12345678-1234-1234-1234-123456789abc";
const target = "abcdefab-1234-1234-1234-123456789abc";
const config = {
  apps: {
    reporting: {
      name: "Reporting",
      path: "../reporting",
      roles: ["reporting/reviewer"],
    },
  },
};
const registry = {
  revision: 14,
  harness: "codex",
  host: { root: ".", nativeProjectId: "fixture-project" },
  roles: {
    coordinator: {
      publicName: "workspace-operator",
      worktree: ".",
      conversations: { codex: id, claude: target },
    },
    "reporting/reviewer": {
      worktree: "../reporting/.worktrees/reviewer",
      harness: "claude",
      conversations: { claude: target, codex: id },
    },
  },
};
const frontend = {
  pid: 42,
  ppid: 41,
  harness: "codex",
  id,
  remoteRequested: true,
  cwd: "/repo",
};
const pane = {
  pane: "%1",
  session: "codex-fixture",
  name: "workspace-operator",
  dead: false,
  role: "coordinator",
  harness: "codex",
  id,
  frontends: [frontend],
};
const windows = {
  "workspace-operator": "workspace-operator",
  "tools-kit": "tools-kit",
  "reporting/reviewer": "reporting-reviewer",
};
const settings = {
  namespace: "fixture",
  windows,
  claudeChannel: "fixture-monitor",
  remoteControl: true,
};
const slot = () => ({
  role: "workspace-operator",
  harness: "codex",
  state: "missing",
  id,
  cwd: "/repo",
  worktree: "/repo",
  name: "workspace-operator",
  session: "codex-fixture",
  remoteControl: true,
  marker: "fixture-marker",
});

test("socket override is explicit, absolute and fails closed when invalid", () => {
  assert.equal(
    controlSocket({ CODEX_CONTROL_SOCKET: "/explicit/socket" }),
    "/explicit/socket",
  );
  assert.equal(
    controlSocket({ HOME: "/home/user" }),
    "/home/user/.codex/app-server-control/app-server-control.sock",
  );
  for (const value of ["", "relative/socket"])
    assert.throws(
      () => controlSocket({ CODEX_CONTROL_SOCKET: value }),
      /absolute/,
    );
});

test("Claude channel refuses a symlink config without changing its target", (t) => {
  const { root } = startupFixture(t);
  mkdirSync(join(root, "var/session-frontends"), { recursive: true });
  const original = join(root, "original.json");
  writeFileSync(original, "private fixture");
  symlinkSync(original, join(root, `var/session-frontends/${target}.mcp.json`));
  assert.throws(
    () =>
      roleChannel(
        { root, varDir: join(root, "var") },
        true,
        {
          ...slot(),
          role: "reporting/reviewer",
          harness: "claude",
          id: target,
        },
        settings.claudeChannel,
      ),
    /exact owned match/,
  );
  assert.equal(readFileSync(original, "utf8"), "private fixture");
});

test("resume lock excludes concurrent helpers across an await and releases on descriptor close", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sessions-lock-"));
  t.after(() => rmSync(root, { recursive: true }));
  const path = join(root, "lock");
  await resumeLock(path, async () => {
    await Promise.resolve();
    await assert.rejects(
      () => resumeLock(path, () => assert.fail("duplicate lock")),
      /lock unavailable/,
    );
  });
  assert.equal(await resumeLock(path, () => "released"), "released");
});

test("alphabetical insertion swaps only known windows and leaves unknown windows fixed", () => {
  const calls = [];
  const value = structuredClone(registry);
  value.roles["tools-kit"] = {};
  sortWindows(
    value,
    config,
    slot(),
    (args) => {
      calls.push(args);
      return args[0] === "list-panes"
        ? "@1\t1\tworkspace-operator\tcoordinator\tcodex\n@2\t2\tscratch\t\t\n@3\t3\ttools-kit\ttools-kit\tcodex"
        : "";
    },
    settings,
  );
  assert.deepEqual(calls.slice(1), [["swap-window", "-s", "@3", "-t", "@1"]]);
});

test("--new is limited to resuming Claude slots", async (t) => {
  await assert.rejects(main({}, ["plan", "--new"]), /only with resume/);
  const { root } = startupFixture(t, { linkDependencies: false });
  await assert.rejects(
    main(
      {
        tools: availableTools,
        processes: () => [],
        panes: () => [],
        tmux: () => assert.fail("rejected --new touched tmux"),
      },
      ["resume", "--new", "--root", root, "--role", "workspace-operator"],
    ),
    /only Claude/,
  );
  const path = join(root, ".coordination-kit/registry.json");
  writeFileSync(
    path,
    JSON.stringify({
      ...JSON.parse(readFileSync(path, "utf8")),
      harness: "claude",
    }),
  );
  const kit = join(root, "node_modules/@andornaut/coordination-kit");
  mkdirSync(join(kit, "dist"), { recursive: true });
  writeFileSync(
    join(kit, "package.json"),
    readFileSync(
      new URL(
        "../node_modules/@andornaut/coordination-kit/package.json",
        import.meta.url,
      ),
    ),
  );
  writeFileSync(join(kit, "dist", "cli.js"), "", { flag: "wx" });
  const launches = [];
  await main(
    {
      tools: availableTools,
      processes: () => [],
      panes: () => [],
      socketAvailable: async () => false,
      tmux: (args) => {
        if (args[0] === "new-session") launches.push(args.at(-1));
        return args[0] === "new-session" ? "%1" : "";
      },
      output: () => {},
    },
    [
      "resume",
      "--new",
      "--held",
      "--root",
      root,
      "--role",
      "workspace-operator",
    ],
  );
  assert.equal(launches.length, 1);
  assert.match(launches[0], new RegExp(`'--session-id' '${target}'`));
  assert.doesNotMatch(launches[0], /'--resume'/);
});

test("Bash wrapper descendants are inspected without pane_start_command or terminal contents", () => {
  const all = [
    { pid: 40, ppid: 1 },
    { pid: 41, ppid: 40 },
    frontend,
    { ...frontend, pid: 99, ppid: 1 },
  ];
  const panes = inspectPanes(all, (args) => {
    assert.equal(args.includes("capture-pane"), false);
    assert.equal(args.join(" ").includes("pane_start_command"), false);
    return "%1\tcodex-fixture\tcoordinator\t0\t40\t\t\t\tcodex\n%2\tcodex-fixture\tshell\t0\t50\t\t\t\tbash";
  });
  assert.deepEqual(panes[0].frontends, [frontend]);
  assert.deepEqual(
    panes.map((p) => p.shell),
    [false, true],
  );
});

test("process snapshot follows exact argv identity and CWD only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-proc-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "42"));
  writeFileSync(join(dir, "42/stat"), "42 (codex) S 41 0");
  writeFileSync(
    join(dir, "42/cmdline"),
    ["codex", "resume", "--remote", "unix:///socket", id, ""].join("\0"),
  );
  symlinkSync("/repo", join(dir, "42/cwd"));
  assert.deepEqual(processes(dir, "/socket"), [frontend]);
  mkdirSync(join(dir, "43"));
  writeFileSync(join(dir, "43/stat"), "43 (unrelated name) S 1 0");
  assert.deepEqual(processes(dir, "/socket"), [frontend, { pid: 43, ppid: 1 }]);
});

test("resident socket status does not inherit helper environment or expose other values", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "session-env-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "42"));
  writeFileSync(join(dir, "42/environ"), "UNRELATED=fixture\0");
  assert.deepEqual(runnerSocket(42, "/managed/socket", dir), {
    pid: 42,
    readable: true,
    present: false,
    matching: false,
  });
  writeFileSync(
    join(dir, "42/environ"),
    "CODEX_CONTROL_SOCKET=/managed/socket\0UNRELATED=fixture\0",
  );
  assert.equal(runnerSocket(42, "/managed/socket", dir).matching, true);
  writeFileSync(join(dir, "42/environ"), "CODEX_CONTROL_SOCKET=/different\0");
  const result = runnerSocket(42, "/managed/socket", dir);
  assert.equal(result.present, true);
  assert.equal(result.matching, false);
  assert.equal(JSON.stringify(result).includes("/different"), false);
  assert.throws(() => runnerSocket("../42", "/managed/socket", dir), /Invalid/);
});

test("dead resume uses new quoted command and exact markers, never kill or send-keys", () => {
  const calls = [];
  const current = {
    ...slot(),
    state: "dead",
    pane: "%1",
    cwd: "/repo/it's here",
  };
  resumeSlot(current, "/managed/socket", "original+marker/path", (args) => {
    calls.push(args);
    return "";
  });
  assert.deepEqual(calls[0].slice(0, 5), [
    "respawn-pane",
    "-t",
    "%1",
    "-c",
    current.cwd,
  ]);
  assert.match(calls[0][5], /CODEX_CONTROL_SOCKET=/);
  assert.match(
    calls[0][5],
    /^tmux set-option -p -t "\$TMUX_PANE" remain-on-exit on && exec /,
  );
  assert.equal(
    calls.some((args) => args[0] === "kill-pane" || args[0] === "send-keys"),
    false,
  );
  assert.equal(
    calls.find((args) => args.includes("@game-handoff-marker")).at(-1),
    "original+marker/path",
  );
});

test("a missing shared slot joins its existing tmux session", () => {
  const calls = [];
  const result = resumeSlot(slot(), "/managed/socket", null, (args) => {
    calls.push(args);
    return args[0] === "list-sessions"
      ? "codex-fixture"
      : args[0] === "new-window"
        ? "%2"
        : "";
  });
  assert.equal(result.action, "resume-requested");
  const created = calls.find((args) => args[0] === "new-window");
  assert.equal(created.includes("codex-fixture:"), true);
  assert.equal(created[created.indexOf("-n") + 1], "workspace-operator");
});

function startupFixture(t, { linkDependencies = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "session-startup-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const root = join(dir, "repo");
  mkdirSync(join(root, ".coordination-kit"), { recursive: true });
  mkdirSync(join(dir, "reporting/.worktrees/reviewer"), { recursive: true });
  writeFileSync(
    join(root, "roles.json"),
    JSON.stringify({ schema: 1, protocol: ["Preserve fixture work."] }),
  );
  writeFileSync(
    join(root, "coordination-kit.json"),
    JSON.stringify({
      schema: 1,
      timezone: "America/Toronto",
      wakeMinutes: [],
      ...config,
      kits: {},
      sharedRoles: ["coordinator"],
    }),
  );
  const value = {
    ...registry,
    schema: 1,
    updatedAt: "2026-11-12T00:00:00Z",
    operations: {},
    transfers: [],
    roles: Object.fromEntries(
      Object.entries(registry.roles).map(([role, record]) => [
        role,
        { ...record, ownership: "active" },
      ]),
    ),
  };
  writeFileSync(
    join(root, ".coordination-kit/registry.json"),
    JSON.stringify(value),
  );
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ sessions: settings }),
  );
  if (linkDependencies)
    symlinkSync(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(root, "node_modules"),
      "dir",
    );
  return { root, registry: value };
}

const availableTools = () => ({ launchIssues: [], capabilities: [] });

test("public session planning accepts only exact runtime ownership and preserves live panes", async (t) => {
  const { root } = startupFixture(t);
  const owner = { ...frontend, cwd: root };
  const exact = { ...pane, frontends: [owner] };
  const unmarked = { ...exact, role: "", harness: "", id: "" };
  const shell = { ...exact, frontends: [], shell: true };
  const dead = { ...exact, frontends: [], dead: true };
  const selection = ["--root", root, "--role", "workspace-operator"];
  const scenarios = [
    ["pane without markers", [unmarked], [owner], "live"],
    [
      "local-only frontend",
      [{ ...exact, frontends: [{ ...owner, remoteRequested: false }] }],
      [],
      "live",
    ],
    ["duplicate panes", [exact, { ...exact, pane: "%2" }], [owner], "blocked"],
    ["foreign pane ID", [{ ...exact, id: target }], [owner], "blocked"],
    [
      "foreign native root",
      [{ ...exact, frontends: [{ ...owner, cwd: "/wrong" }] }],
      [],
      "blocked",
    ],
    ["unrecognized child", [{ ...unmarked, frontends: [] }], [], "blocked"],
    ["exact inactive shell", [shell], [], "dead"],
    [
      "inactive shell without exact marker",
      [{ ...shell, role: "" }],
      [],
      "blocked",
    ],
    ["inactive shell with a live owner", [shell], [owner], "blocked"],
    ["dead pane without exact marker", [{ ...dead, role: "" }], [], "blocked"],
    [
      "unreadable possible owner",
      [],
      [{ pid: 43, harness: "codex", cwd: root, unreadable: "cmdline" }],
      "blocked",
    ],
  ];
  for (const [name, panes, owners, expected] of scenarios) {
    let observed;
    await main(
      {
        tools: availableTools,
        processes: () => owners,
        panes: () => panes,
        socketAvailable: async () => true,
        tmux: () => assert.fail("planning must leave tmux untouched"),
        output: (text) => ([observed] = JSON.parse(text).slots),
      },
      ["plan", ...selection],
    );
    assert.equal(observed.state, expected, name);
    if (name === "local-only frontend")
      assert.equal(observed.remoteRequested, false);
  }
  const ports = {
    tools: availableTools,
    processes: () => [],
    panes: () => [],
    output: () => {},
  };
  await assert.rejects(
    main(ports, ["plan", ...selection, "--harness", "claude"]),
    /--held/,
  );
  await main(ports, ["plan", ...selection, "--harness", "claude", "--held"]);
});

test("read-only planning defaults to every role and reports an unbound role", async (t) => {
  const { root, registry: value } = startupFixture(t);
  value.roles["reporting/reviewer"].conversations = {
    ...value.roles["reporting/reviewer"].conversations,
    claude: null,
  };
  writeFileSync(
    join(root, ".coordination-kit/registry.json"),
    JSON.stringify(value),
  );
  let report;
  const ports = {
    tools: availableTools,
    processes: () => [],
    panes: () => [],
    socketAvailable: async () => true,
    output: (text) => (report = JSON.parse(text)),
  };
  await main(ports, ["plan", "--root", root]);
  assert.deepEqual(
    report.slots.map(({ role }) => role),
    ["workspace-operator", "reporting/reviewer"],
  );
  const art = report.slots.find(({ role }) => role === "reporting/reviewer");
  assert.equal(art.state, "blocked");
  assert.equal(art.id, null);
  assert.equal(art.brief, null);
  assert.match(art.reason, /no registered claude conversation/);
  await assert.rejects(main(ports, ["resume", "--root", root]), /--role/);
});

test("orientation reuses its ID and reports an ambiguous send without private output", (t) => {
  const { root } = startupFixture(t);
  const calls = [];
  const brief = {
    hash: "brief-hash",
    path: "/repo/var/session-briefs/brief.md",
  };
  const send = (args) => {
    calls.push(args);
    return {
      duplicate: calls.length > 1,
      message: { state: "sent" },
      wake: { status: "accepted" },
    };
  };
  const first = queueOrientation(root, slot(), brief, send);
  const second = queueOrientation(root, slot(), brief, send);
  assert.equal(first.id, second.id);
  assert.equal(calls.length, 2, "one send per orientation, no dispatch");
  for (const flag of ["dispatch", "message", "--from", "unblock"])
    assert.equal(calls.flat().includes(flag), false, flag);
  const failure = queueOrientation(root, slot(), brief, () => {
    throw new Error("private output");
  });
  assert.equal(failure.id, first.id);
  assert.equal(failure.state, "unavailable");
  assert.equal(
    failure.nextAction,
    `Check coordination-kit msg status ${first.id} with the canonical coordinator root before any retry`,
  );
  assert.equal(JSON.stringify(failure).includes("private output"), false);
});

test("brief CLI writes orientation only and never launches or messages", async (t) => {
  const { root } = startupFixture(t);
  writeFileSync(
    join(root, "roles.json"),
    JSON.stringify({
      schema: 1,
      roles: {
        coordinator: { scope: "workspace", owns: ["Shared release reviews."] },
      },
    }),
  );
  let output;
  await main(
    {
      processes: () => [],
      panes: () => [],
      tools: availableTools,
      socketAvailable: async () => false,
      tmux: () => assert.fail("artifact command launched frontend"),
      message: () => assert.fail("artifact command sent message"),
      output: (text) => {
        output = JSON.parse(text);
      },
    },
    ["brief", "--root", root, "--role", "workspace-operator", "--held"],
  );
  assert.equal(output.slots[0].state, "missing");
  const brief = readFileSync(output.slots[0].brief.path, "utf8");
  assert.match(brief, /preserve the handoff hold/i);
  assert.match(brief, /^Role workspace-operator on codex\./m);
  assert.match(
    brief,
    /Checkpoint \.coordination-kit\/handoffs\/coordinator\/current\.md/,
  );
  assert.match(brief, /Owns Shared release reviews\./);
  assert.match(
    brief,
    /Registered contacts include workspace-operator, reporting\/reviewer\./,
  );
});

for (const mode of [
  "normal",
  "delayed",
  "held",
  "unverified",
  "wrong-pane",
  "changed-during-wait",
  "missing-core",
]) {
  test(`resume startup boundary: ${mode}`, async (t) => {
    const { root } = startupFixture(t);
    let launched = false;
    let output;
    let waits = 0;
    const calls = [];
    const currentFrontend = { ...frontend, cwd: root };
    const ports = {
      tools: () => ({
        capabilities: [],
        launchIssues: mode === "missing-core" ? ["missing core CLI"] : [],
      }),
      processes: () => (launched ? [currentFrontend] : []),
      panes: () =>
        launched
          ? [
              {
                ...pane,
                pane: mode === "wrong-pane" ? "%2" : pane.pane,
                frontends: [currentFrontend],
              },
            ]
          : [],
      socketAvailable: async () => true,
      startupWait: async (ms) => {
        assert.equal(ms, 250);
        waits++;
        if (mode === "delayed" && waits === 2) launched = true;
        if (mode === "changed-during-wait") {
          const path = join(root, ".coordination-kit/registry.json");
          const value = JSON.parse(readFileSync(path, "utf8"));
          writeFileSync(
            path,
            JSON.stringify({ ...value, revision: value.revision + 1 }),
          );
        }
      },
      tmux: (args) => {
        calls.push(args);
        if (args[0] === "new-window" || args[0] === "new-session") {
          if (!["unverified", "delayed", "changed-during-wait"].includes(mode))
            launched = true;
          return "%1";
        }
        return "";
      },
      message: (args) => {
        calls.push(args);
        return { message: { state: "sent" }, wake: { status: "accepted" } };
      },
      output: (text) => {
        output = JSON.parse(text);
      },
    };
    const args = [
      "resume",
      "--root",
      root,
      "--role",
      "workspace-operator",
      ...(mode === "held" ? ["--held"] : []),
    ];
    if (mode === "missing-core") {
      await assert.rejects(main(ports, args), /missing core CLI/);
      assert.deepEqual(calls, []);
      return;
    }
    await main(ports, args);
    const sent = calls.filter((args) => args.includes("msg"));
    const shouldSend = mode === "normal" || mode === "delayed";
    assert.equal(sent.length, shouldSend ? 1 : 0);
    assert.equal(
      output.slots[0].orientation.state,
      shouldSend ? "sent" : "not-sent",
    );
    assert.equal(
      waits,
      { delayed: 2, unverified: 8, "changed-during-wait": 1 }[mode] ?? 0,
    );
    const launch = calls.find((args) => args.includes("new-session"));
    if (launch) {
      assert.equal(launch.at(-1).includes("brief.md"), false);
      assert.equal(launch[launch.indexOf("-n") + 1], "workspace-operator");
    }
  });
}

test("delayed frontend visibility requires explicit guarded orientation completion", async (t) => {
  const { root } = startupFixture(t);
  let visible = false;
  let output;
  const messages = [];
  const stored = new Map();
  const ports = {
    tools: availableTools,
    processes: () => (visible ? [{ ...frontend, cwd: root }] : []),
    panes: () =>
      visible ? [{ ...pane, frontends: [{ ...frontend, cwd: root }] }] : [],
    socketAvailable: async () => true,
    startupWait: async () => {},
    tmux: (args) => (args[0] === "new-session" ? "%1" : ""),
    message: (args) => {
      messages.push(args);
      // The store send seam: a repeated ID with identical content stores nothing new.
      const option = (name) => args[args.indexOf(name) + 1];
      const id = args[5];
      const record = {
        id,
        to: option("--to"),
        body: readFileSync(option("--body-file"), "utf8"),
      };
      const duplicate = stored.has(id);
      if (duplicate) assert.deepEqual(stored.get(id), record, "id-conflict");
      stored.set(id, record);
      return {
        duplicate,
        message: { id, state: "sent" },
        wake: { status: "accepted" },
      };
    },
    output: (text) => {
      output = JSON.parse(text);
    },
  };
  const selection = ["--root", root, "--role", "workspace-operator"];
  await main(ports, ["resume", ...selection]);
  assert.equal(output.slots[0].orientation.state, "not-sent");
  assert.match(
    output.slots[0].orientation.nextAction,
    /brief --dispatch --role workspace-operator/,
  );
  assert.deepEqual(messages, []);
  visible = true;
  ports.tmux = () => assert.fail("live completion mutated tmux");
  await main(ports, ["resume", ...selection]);
  assert.deepEqual(messages, []);
  await main(ports, ["brief", "--dispatch", ...selection]);
  const first = output.slots[0].orientation;
  assert.equal(first.state, "sent");
  assert.equal(first.wake, "accepted");
  assert.equal(first.handling, "unverified");
  await main(ports, ["brief", "--dispatch", ...selection]);
  assert.equal(output.slots[0].orientation.id, first.id);
  assert.equal(messages.length, 2);
  assert.deepEqual([...stored.keys()], [first.id]);
  assert.equal(stored.get(first.id).to, "workspace-operator");
  assert.equal(
    messages.flat().includes("--intent"),
    false,
    "orientation uses the default queue intent",
  );
});

for (const mode of [
  "held",
  "blocked",
  "missing",
  "local-only",
  "socket",
  "changed-registry",
  "changed-catalog",
]) {
  test(`explicit brief dispatch preserves unavailable or protected owner: ${mode}`, async (t) => {
    const { root } = startupFixture(t);
    let snapshots = 0;
    const ports = {
      tools: availableTools,
      processes: () => {
        if (++snapshots === 2 && mode === "changed-registry") {
          const path = join(root, ".coordination-kit/registry.json");
          const value = JSON.parse(readFileSync(path, "utf8"));
          writeFileSync(
            path,
            JSON.stringify({ ...value, revision: value.revision + 1 }),
          );
        }
        if (snapshots === 2 && mode === "changed-catalog") {
          const path = join(root, "roles.json");
          const value = JSON.parse(readFileSync(path, "utf8"));
          value.protocol.push("Keep fixture identity unchanged.");
          writeFileSync(path, JSON.stringify(value));
        }
        return mode === "missing" ? [] : [{ ...frontend, cwd: root }];
      },
      panes: (all) =>
        mode === "missing"
          ? []
          : [
              {
                ...pane,
                frontends: [
                  {
                    ...all[0],
                    id: mode === "blocked" ? target : id,
                    remoteRequested: mode !== "local-only",
                  },
                ],
              },
            ],
      socketAvailable: async () => mode !== "socket",
      tmux: () => assert.fail("brief dispatch touched tmux"),
      message: () => assert.fail("ineligible owner messaged"),
      output: (text) => {
        const result = JSON.parse(text).slots[0].orientation;
        assert.equal(result.state, "not-sent");
        assert.match(result.id, /^[0-9a-f-]{36}$/);
      },
    };
    await main(ports, [
      "brief",
      "--dispatch",
      "--root",
      root,
      "--role",
      "workspace-operator",
      ...(mode === "held" ? ["--held"] : []),
    ]);
  });
}

test("Claude brief dispatch does not require the Codex control socket", async (t) => {
  const { root } = startupFixture(t);
  const path = join(root, ".coordination-kit/registry.json");
  writeFileSync(
    path,
    JSON.stringify({
      ...JSON.parse(readFileSync(path, "utf8")),
      harness: "claude",
    }),
  );
  const claude = { ...frontend, harness: "claude", id: target, cwd: root };
  const messages = [];
  let output;
  await main(
    {
      tools: availableTools,
      processes: () => [claude],
      panes: () => [
        {
          ...pane,
          session: "claude-fixture",
          harness: "claude",
          id: target,
          frontends: [claude],
        },
      ],
      socketAvailable: async () => false,
      tmux: () => assert.fail("brief dispatch touched tmux"),
      message: (args) => {
        messages.push(args);
        return {
          duplicate: false,
          message: { id: args[5], state: "sent" },
          wake: { status: "accepted" },
        };
      },
      output: (text) => {
        output = JSON.parse(text);
      },
    },
    ["brief", "--dispatch", "--root", root, "--role", "workspace-operator"],
  );
  assert.equal(output.slots[0].harness, "claude");
  assert.equal(output.slots[0].orientation.state, "sent");
  assert.equal(messages.length, 1);
});

test("dispatch flag cannot add messaging to other session verbs", async () => {
  for (const command of ["plan", "check", "resume"])
    await assert.rejects(main({}, [command, "--dispatch"]), /only with brief/);
});

test("a handoff marker is accepted only for resume", async () => {
  for (const command of ["plan", "check", "brief"])
    await assert.rejects(
      main({}, [command, "--handoff-marker", "fixture"]),
      /--handoff-marker is supported only with resume/,
    );
});

test("session help lists only applicable options without inspecting the workspace", async () => {
  let output;
  const ports = { output: (value) => (output = value) };
  await main(ports, ["--help", "--root", "/nonexistent-coordinator"]);
  assert.match(output, /Commands:\n  plan\b/);
  assert.match(output, /--role ROLE/);
  assert.doesNotMatch(output, /--dispatch|--new|--handoff-marker/);
  await main(ports, ["brief", "-h", "--root", "/nonexistent-coordinator"]);
  assert.match(output, /Usage: sessions\.mjs brief/);
  assert.match(output, /--dispatch/);
  assert.doesNotMatch(output, /--new|--handoff-marker/);
  await main(ports, ["resume", "--help", "--root", "/nonexistent-coordinator"]);
  assert.match(output, /Usage: sessions\.mjs resume/);
  assert.match(output, /--new/);
  assert.match(output, /--handoff-marker TEXT/);
  assert.doesNotMatch(output, /--dispatch/);
});
