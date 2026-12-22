import assert from "node:assert/strict";

import { test } from "vitest";

import { normaliseRoleList, readRoleList } from "./coordination-cli.ts";
import {
  appForRole,
  CODEX_TITLE_CONFIG,
  identity,
  launchArgs,
  marker,
  modeMatches,
  plan,
  sessionName,
} from "./session-plan.ts";
import { launchSession, markPane } from "./sessions.ts";
import { coordinationKit, roleEntry } from "./testing/coordination-kit.ts";
import type { Pane, ProcessInfo, Session, SessionSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

const root = "/fixture";
const socket = "/tmp/control.sock";
// Resolved settings, as readWorkspaceSettings returns them for a root named "workspace".
const workspaceDefaults: SessionSettings = {
  tmuxSessionSuffix: "workspace",
  claude: { mode: "auto", remoteControl: false },
  codex: { mode: "auto" },
  mistral: { mode: "auto" },
};
const roles = ["maintainer", "other/editor", "ops"];
const apps: Record<string, string> = { maintainer: "first", "other/editor": "second" };
const paths: Record<string, string> = { first: "/fixture/project-a", second: "/fixture/project-b" };
const shorts: Record<string, string> = { first: "ada", second: "second" };
const roleList = normaliseRoleList({
  schema: 1,
  revision: 3,
  root,
  stateDir: "/fixture/.coordination-kit",
  codexControlSocket: socket,
  apps: [
    ...Object.entries(paths).map(([app, path]) => ({
      app,
      path,
      branch: "main",
      short: shorts[app],
      instructions: null,
    })),
    { app: "ops", path: root, branch: "main", short: "ops", instructions: null },
  ],
  roles: roles.map((role, index) =>
    roleEntry(role, {
      ...(apps[role]
        ? { app: apps[role], short: shorts[apps[role]], role: role.split("/").at(-1) }
        : {}),
      cwd: paths[apps[role] ?? ""] ?? root,
      conversations: {
        codex: `10000000-0000-4000-8000-00000000000${index}`,
      },
    }),
  ),
});

test("uses exact app membership and names sessions after app short names", () => {
  const settings = { ...workspaceDefaults, tmuxSessionSuffix: "team" };
  const sessions = plan(roleList, { roles, settings }, [], []);
  assert.deepEqual(
    sessions.map(({ appId, cwd, name, role, title, tmuxSession }) => ({
      role,
      appId,
      cwd,
      tmuxSession,
      name,
      title,
    })),
    [
      {
        role: "maintainer",
        appId: "first",
        cwd: "/fixture/project-a",
        tmuxSession: "codex-team",
        name: "ada-maintainer",
        title: "ada-maintainer",
      },
      {
        role: "ops",
        appId: null,
        cwd: "/fixture",
        tmuxSession: "codex-team",
        name: "ops",
        title: "ops",
      },
      {
        role: "other/editor",
        appId: "second",
        cwd: "/fixture/project-b",
        tmuxSession: "codex-team",
        name: "second-editor",
        title: "second-editor",
      },
    ],
  );
  const editor = roleList.roles["other/editor"]!;
  assert.equal(sessionName(editor), "second-editor");
  assert.equal(appForRole(editor), "second");
  assert.equal(appForRole(roleList.roles.ops!), null);
});

test("a single-role app's session is its app ID and a named role's is short-role", () => {
  // The fixture port lists every app, kits and the workspace role included.
  const ck = coordinationKit({
    revision: 1,
    roles: [
      roleEntry("delivery-kit", { short: "dk", cwd: "/games/delivery-kit" }),
      roleEntry("games-workspace", { short: "games", cwd: "/games" }),
      roleEntry("archies-dog-walks/tech", {
        app: "archies-dog-walks",
        short: "archie",
        role: "tech",
        cwd: "/archies-dog-walks",
      }),
    ],
  });
  const games = readRoleList({ ck }, "/games");
  assert.deepEqual(JSON.parse(String(ck("/games", ["role", "list"]).stdout)).apps, [
    {
      app: "delivery-kit",
      name: "delivery-kit",
      path: "/games/delivery-kit",
      branch: "main",
      short: "dk",
      instructions: null,
    },
    {
      app: "games-workspace",
      name: "games-workspace",
      path: "/games",
      branch: "main",
      short: "games",
      instructions: null,
    },
    {
      app: "archies-dog-walks",
      name: "archies-dog-walks",
      path: "/archies-dog-walks",
      branch: "main",
      short: "archie",
      instructions: null,
    },
  ]);
  const names = ["delivery-kit", "games-workspace", "archie-tech"];
  assert.deepEqual(Object.values(games.roles).map(sessionName), names);
  const sessions = plan(
    games,
    { roles: Object.keys(games.roles), settings: workspaceDefaults, includeUnbound: true },
    [],
    [],
  );
  assert.deepEqual(
    sessions.map(({ name, title }) => [name, title]),
    names.toSorted().map((name) => [name, name]),
  );
});

test("requires an exact registered role while preserving the existing pane binding", () => {
  const settings = workspaceDefaults;
  assert.throws(
    () => plan(roleList, { roles: ["former-operator"], settings }, [], []),
    /Unknown ADDRESS former-operator/,
  );

  const id = roleList.roles.ops!.conversations.codex;
  const frontend = { harness: "codex", id, cwd: root, remoteRequested: true };
  const pane = {
    pane: "%8",
    role: "ops",
    harness: "codex",
    id,
    session: "codex-workspace",
    name: "ops",
    dead: false,
    frontends: [frontend],
  };
  const sessions = plan(
    roleList,
    {
      roles: ["ops"],
      settings,
    },
    [pane],
    [frontend],
  );
  const session = sessions[0]!;
  assert.equal(session.state, "live");
  assert.equal(session.pane, "%8");
  assert.equal(session.marker, marker(roleList.revision, "ops", "codex", String(id)));
  assert.equal(session.role, "ops");
  const calls: string[][] = [];
  markPane(session, undefined, (args) => {
    calls.push(args);
    return "";
  });
  assert.deepEqual(calls[0], ["set-option", "-p", "-t", "%8", "@session-role", "ops"]);
});

test("reads schema 6 settings with defaults for every key but the schema", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  const notify = ["games-workspace"];
  assert.deepEqual(settings({ schema: 6, delivery: { managed: true, notify } }), {
    ...workspaceDefaults,
    deliveryManaged: true,
    deliveryNotify: notify,
  });
  const defaults = settings({ schema: 6 });
  assert.equal(defaults.deliveryManaged, false);
  assert.deepEqual(defaults.deliveryNotify, []);
  assert.deepEqual(settings({ schema: 6, harnesses: {}, delivery: {} }), defaults);
  assert.deepEqual(
    settings({ schema: 6, harnesses: { claude: {}, codex: {} }, delivery: {} }),
    defaults,
  );
  assert.deepEqual(
    settings({
      schema: 6,
      tmuxSessionSuffix: "games",
      harnesses: { claude: { mode: "bypass", remoteControl: true }, codex: { mode: "bypass" } },
    }),
    {
      tmuxSessionSuffix: "games",
      claude: { mode: "bypass", remoteControl: true },
      codex: { mode: "bypass" },
      mistral: { mode: "auto" },
      deliveryManaged: false,
      deliveryNotify: [],
    },
  );
});

test("rejects other schemas, unknown keys and invalid values", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  for (const other of [{}, { schema: 4 }, { schema: 5 }, { schema: 7 }]) {
    assert.throws(() => settings(other), /schema must be 6/);
  }
  assert.throws(
    () => readWorkspaceSettings("/workspace", () => "{"),
    /\/workspace\/workspace-kit\.json: invalid JSON: /,
  );
  for (const key of ["tmux", "claude", "codex", "namespace"]) {
    assert.throws(() => settings({ schema: 6, [key]: {} }), new RegExp(`unknown settings ${key}`));
  }
  assert.throws(
    () => settings({ schema: 6, tmuxSessionSuffix: "games", namespace: "games" }),
    /unknown settings namespace/,
  );
  assert.throws(
    () => settings({ schema: 6, delivery: { startup: "coordinator" } }),
    /only managed/,
  );
  assert.throws(() => settings({ schema: 6, delivery: null }), /delivery must contain/);
  assert.throws(
    () => settings({ schema: 6, delivery: { managed: "coordinator" } }),
    /delivery\.managed must be true or false/,
  );
  assert.throws(
    () => settings({ schema: 6, delivery: { notify: ["a", "a"] } }),
    /delivery\.notify must be a list of distinct addresses/,
  );
  const harnesses = (value: unknown) => settings({ schema: 6, harnesses: value });
  for (const value of [null, { gemini: {} }]) {
    assert.throws(() => harnesses(value), /harnesses must contain only claude, codex and mistral$/);
  }
  for (const claude of [null, { model: "opus" }]) {
    assert.throws(
      () => harnesses({ claude }),
      /harnesses\.claude must contain only mode and remoteControl$/,
    );
  }
  assert.throws(
    () => harnesses({ claude: { remoteControl: "yes" } }),
    /harnesses\.claude\.remoteControl must be true or false/,
  );
  for (const mistral of [null, { remoteControl: true }]) {
    assert.throws(() => harnesses({ mistral }), /harnesses\.mistral must contain only mode$/);
  }
  for (const codex of [null, { remoteControl: true }]) {
    assert.throws(() => harnesses({ codex }), /harnesses\.codex must contain only mode$/);
  }
  for (const harness of ["claude", "codex", "mistral"]) {
    for (const mode of ["full-auto", null]) {
      assert.throws(
        () => harnesses({ [harness]: { mode } }),
        new RegExp(`harnesses\\.${harness}\\.mode must be bypass or auto`),
      );
    }
  }
});

test("settings apply the tmux name rule to the tmux session suffix", () => {
  const settings = (root: string, tmuxSessionSuffix?: unknown) =>
    readWorkspaceSettings(root, () => JSON.stringify({ schema: 6, tmuxSessionSuffix }))
      .tmuxSessionSuffix;
  for (const tmuxSessionSuffix of ["my.app", "games: ada", 4]) {
    assert.throws(
      () => settings("/workspace", tmuxSessionSuffix),
      /invalid tmuxSessionSuffix: use letters, digits, hyphens or underscores/,
    );
  }
  assert.equal(settings("/srv/my.app"), "my-app");
  assert.equal(settings("/srv/.app"), "workspace");
});

test("rejects duplicate launch targets", () => {
  const ck = coordinationKit({
    revision: 1,
    roles: [
      roleEntry("ada/maintainer", { app: "ada", role: "maintainer", cwd: root }),
      roleEntry("ada-maintainer", { short: "ada-main", cwd: root }),
    ],
  });
  const colliding = readRoleList({ ck }, root);
  assert.throws(
    () =>
      plan(
        colliding,
        { roles: Object.keys(colliding.roles), settings: workspaceDefaults, includeUnbound: true },
        [],
        [],
      ),
    /Duplicate launch target codex-workspace:ada-maintainer/,
  );
});

test("ignores role names in other tmux sessions but preserves exact or ambiguous frontends", () => {
  const options = { roles: ["maintainer"], settings: workspaceDefaults };
  const nativeId = roleList.roles.maintainer!.conversations.codex;
  const other = {
    pane: "%1",
    role: "maintainer",
    harness: "codex",
    id: roleList.roles.ops!.conversations.codex,
    session: "codex-other",
    name: "ada-maintainer",
    dead: false,
    frontends: [],
  };
  assert.equal(plan(roleList, options, [other], [])[0]?.state, "missing");
  const owner = {
    harness: "codex",
    id: nativeId,
    cwd: "/fixture/project-a",
    remoteRequested: true,
  };
  assert.match(
    String(plan(roleList, options, [other], [owner])[0]?.reason),
    /outside a verified live pane/,
  );
  const pane = { ...other, id: nativeId, frontends: [owner] };
  assert.equal(plan(roleList, options, [pane], [owner])[0]?.state, "live");
  assert.match(
    String(plan(roleList, options, [pane], [owner, owner])[0]?.reason),
    /Multiple candidate panes or frontend processes/,
  );
  assert.equal(plan(roleList, options, [{ ...pane, role: "ops" }], [owner])[0]?.state, "blocked");
});

test("a Claude session on a cleared conversation is the role's session", () => {
  const current = "20000000-0000-4000-8000-000000000002";
  const cleared = "20000000-0000-4000-8000-000000000001";
  const other = "20000000-0000-4000-8000-000000000009";
  const bindings = structuredClone(roleList);
  const record = bindings.roles.maintainer!;
  record.harness = "claude";
  record.conversations.claude = current;
  record.clearedFrom = [cleared];
  const options = { roles: ["maintainer"], settings: workspaceDefaults };
  const frontend = (conversation: string): ProcessInfo => ({
    pid: 42,
    ...identity(socket, ["claude", "--resume", conversation, "--permission-mode", "auto"]),
    cwd: "/fixture/project-a",
  });
  const pane = (conversation: string, frontends: ProcessInfo[]): Pane => ({
    pane: "%3",
    session: "claude-workspace",
    name: "ada-maintainer",
    dead: false,
    shell: frontends.length === 0,
    role: "maintainer",
    harness: "claude",
    id: conversation,
    frontends,
  });
  const select = (panes: Pane[], processes: ProcessInfo[] = []) =>
    plan(bindings, options, panes, processes)[0]!;
  const tmux = (calls: string[][]) => (args: string[]) => {
    calls.push(args);
    return "";
  };

  // A live frontend still resumed on the cleared ID is live; its markers move to the current ID.
  const live = select([pane(cleared, [frontend(cleared)])], [frontend(cleared)]);
  assert.equal(live.state, "live");
  assert.equal(live.id, current);
  assert.equal(live.missingMarkers, true);
  const repairs: string[][] = [];
  assert.equal(launchSession(live, socket, null, tmux(repairs)).action, "markers-repaired");
  assert.deepEqual(
    repairs.find((args) => args.includes("@agent-thread-id")),
    ["set-option", "-p", "-t", "%3", "@agent-thread-id", current],
  );
  assert.equal(
    select([pane(current, [frontend(cleared)])], [frontend(cleared)]).missingMarkers,
    false,
  );

  // A shell left with cleared-ID markers is dead and relaunches on the current ID.
  const dead = select([pane(cleared, [])]);
  assert.equal(dead.state, "dead");
  const relaunch: string[][] = [];
  launchSession(dead, socket, null, tmux(relaunch));
  assert.equal(relaunch[0]![0], "respawn-pane");
  assert.match(relaunch[0]!.at(-1)!, new RegExp(`'--resume' '${current}'`));
  assert.ok(!relaunch[0]!.at(-1)!.includes(cleared));

  // Any other ID still blocks, and a fresh ID does not take the cleared ones.
  assert.match(
    String(select([pane(other, [frontend(other)])], [frontend(other)]).reason),
    /Live pane identity is ambiguous/,
  );
  assert.equal(select([pane(other, [])]).state, "blocked");
  assert.match(
    String(select([{ ...pane(other, []), dead: true, shell: false }]).reason),
    /Dead session lacks exact/,
  );
  assert.equal(select([{ ...pane(cleared, []), dead: true, shell: false }]).state, "dead");
  const fresh = plan(
    bindings,
    { ...options, fresh: { maintainer: other } },
    [pane(cleared, [])],
    [],
  )[0]!;
  assert.equal(fresh.state, "blocked");
});

test("launches each harness in its mode, with explicit Claude features", () => {
  const session = {
    role: "maintainer",
    name: "ada-maintainer",
    title: "ada-maintainer",
    id: roleList.roles.maintainer!.conversations.codex,
    cwd: "/fixture/project-a",
    mode: "auto" as const,
  };
  const codex = (mode: string[]) => [
    "codex",
    "-c",
    CODEX_TITLE_CONFIG,
    "resume",
    ...mode,
    "--remote",
    `unix://${socket}`,
    "-C",
    session.cwd,
    session.id,
  ];
  assert.deepEqual(
    launchArgs({ ...session, harness: "codex" }, socket),
    codex(["--approve-for-me"]),
  );
  assert.deepEqual(
    launchArgs({ ...session, harness: "codex", mode: "bypass" }, socket),
    codex(["--dangerously-bypass-approvals-and-sandbox"]),
  );
  const claude = ["claude", "--resume", session.id, "--name", session.title];
  const defaults = [...claude, "--permission-mode", "auto"];
  assert.deepEqual(launchArgs({ ...session, harness: "claude" }, socket), defaults);
  assert.deepEqual(launchArgs({ ...session, harness: "claude", mode: "bypass" }, socket), [
    ...claude,
    "--dangerously-skip-permissions",
  ]);
  assert.deepEqual(
    launchArgs(
      {
        ...session,
        harness: "claude",
        remoteControl: true,
        channelConfig: "/fixture/channel.json",
        channelServer: "coordination",
      },
      socket,
    ),
    [
      ...defaults,
      "--remote-control",
      session.title,
      "--mcp-config",
      "/fixture/channel.json",
      "--dangerously-load-development-channels",
      "server:coordination",
    ],
  );
});

test("handoff launch prompt is one final positional argument on every supported target", () => {
  const target = {
    role: "ops",
    id: "12345678-1234-1234-1234-123456789abc",
    cwd: "/fixture/it's here",
    mode: "auto" as const,
  };
  const initial = "Prepare ho-1 from the target's exact instructions";
  for (const [harness, create] of [
    ["claude", false],
    ["claude", true],
    ["codex", false],
    ["mistral", false],
    ["mistral", true],
  ] as const) {
    const plan = {
      ...target,
      harness,
      create,
      ...(harness === "claude"
        ? { channelServer: "coordination-kit", channelConfig: "/fixture/channel.json" }
        : {}),
    };
    const withoutPrompt = launchArgs(plan, socket);
    const withPrompt = launchArgs(plan, socket, initial);
    assert.deepEqual(withPrompt, [...withoutPrompt, "--", initial]);
    assert.deepEqual(identity(socket, withPrompt), identity(socket, withoutPrompt));
  }
});

test("identity reads the launch mode from the frontend command line", () => {
  const id = "20000000-0000-4000-8000-000000000001";
  const mode = (argv: string[]) => identity(socket, argv)?.mode;
  const claude = ["claude", "--resume", id];
  assert.equal(mode([...claude, "--dangerously-skip-permissions"]), "bypass");
  assert.equal(mode([...claude, "--permission-mode", "bypassPermissions"]), "bypass");
  assert.equal(mode([...claude, "--permission-mode=auto"]), "auto");
  assert.equal(mode([...claude, "--permission-mode", "plan"]), null);
  assert.equal(mode(claude), null);
  const codex = ["codex", "-c", "model=x", "resume", "--remote", `unix://${socket}`, id];
  assert.equal(mode([...codex, "--dangerously-bypass-approvals-and-sandbox"]), "bypass");
  // The launch puts the mode option right after `resume`.
  const launched = identity(socket, [
    "codex",
    "-c",
    CODEX_TITLE_CONFIG,
    "resume",
    "--approve-for-me",
    ...codex.slice(4),
  ]);
  assert.deepEqual(launched, {
    harness: "codex",
    id,
    remoteRequested: true,
    mode: "auto",
    threadTitleConfigured: true,
  });
  assert.equal(mode(codex), null);
  assert.equal(
    mode([...codex, "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox"]),
    null,
  );
  const settings = { ...workspaceDefaults, codex: { mode: "bypass" as const } };
  assert.equal(modeMatches(settings, { harness: "claude", requestedMode: "auto" }), true);
  assert.equal(modeMatches(settings, { harness: "codex", requestedMode: "auto" }), false);
  assert.equal(modeMatches(settings, { harness: "codex", requestedMode: null }), false);
});

test("Claude launches with its session name as the local and Remote Control title", () => {
  const bindings = structuredClone(roleList);
  const id = "20000000-0000-4000-8000-000000000001";
  bindings.roles.maintainer!.harness = "claude";
  bindings.roles.maintainer!.conversations.claude = id;
  const readSettings = (claude = {}) =>
    readWorkspaceSettings(root, () =>
      JSON.stringify({ schema: 6, tmuxSessionSuffix: "ops", harnesses: { claude } }),
    );
  const select = (settings: SessionSettings, panes: Pane[] = [], processes: ProcessInfo[] = []) =>
    plan(bindings, { roles: ["maintainer", "ops"], settings }, panes, processes);
  const settings = readSettings({ remoteControl: true });
  const [claude, codex] = select(settings) as [Session, Session];
  const localArgs = [
    "claude",
    "--resume",
    id,
    "--name",
    "ada-maintainer",
    "--permission-mode",
    "auto",
  ];
  assert.equal(claude.tmuxSession, "claude-ops");
  assert.equal(claude.name, "ada-maintainer");
  assert.equal(claude.title, "ada-maintainer");
  assert.equal(claude.effectiveHarness, "claude");
  assert.deepEqual(launchArgs(claude, socket), [
    ...localArgs,
    "--remote-control",
    "ada-maintainer",
  ]);
  assert.equal(claude.remoteControl, true);
  assert.equal(claude.remoteControlTitle, "ada-maintainer");
  // Codex attaches to the control socket; Remote Control is not part of its session.
  assert.equal(codex.harness, "codex");
  assert.equal(codex.tmuxSession, "codex-ops");
  assert.equal(codex.name, "ops");
  assert.equal(codex.title, "ops");
  assert.equal(Object.hasOwn(codex, "remoteControl"), false);
  assert.equal(Object.hasOwn(codex, "remoteControlTitle"), false);
  const [localClaude, localCodex] = select(readSettings()) as [Session, Session];
  assert.deepEqual(launchArgs(localClaude, socket), localArgs);
  assert.equal(Object.hasOwn(localClaude, "remoteControlTitle"), false);
  assert.equal(localClaude.marker, claude.marker);
  assert.deepEqual(localCodex, codex);

  const frontend = { harness: "claude", id, cwd: claude.cwd };
  const pane = {
    pane: "%8",
    session: claude.tmuxSession,
    name: claude.name,
    role: claude.role,
    harness: claude.harness,
    title: "ada-maintainer",
    id,
    dead: false,
    frontends: [frontend],
  };
  const live = select(settings, [pane], [frontend])[0]!;
  assert.equal(live.state, "live");
  assert.equal(
    launchSession(live, socket, undefined, () => assert.fail("tmux was called")).action,
    "preserved",
  );
  const [inactive] = select(settings, [{ ...pane, dead: true, frontends: [] }]);
  assert.deepEqual(inactive, { ...claude, state: "dead", pane: "%8" });
});

test("a single-role app has the same name in both harnesses and across a handoff", () => {
  const bindings = structuredClone(roleList);
  const ops = bindings.roles.ops!;
  const app = {
    ...ops,
    address: "faramir",
    app: "faramir",
    short: "faramir",
    role: null,
    cwd: "/fixture/faramir",
    codexNativeCwd: root,
    claudeLaunchCwd: root,
    conversations: { ...ops.conversations, claude: "20000000-0000-4000-8000-000000000001" },
  };
  for (const effective of ["claude", "codex"] as const) {
    bindings.roles.faramir = { ...app, harness: effective };
    for (const harness of ["claude", "codex"] as const) {
      const [session] = plan(
        bindings,
        { roles: ["faramir"], harness, settings: workspaceDefaults },
        [],
        [],
      );
      assert.equal(session?.harness, harness);
      assert.equal(session?.title, "faramir", `${effective} to ${harness}`);
      assert.equal(session?.name, "faramir");
    }
  }
});

test("a Claude role in a multi-role app uses the app and role in its display title", () => {
  const bindings = structuredClone(roleList);
  const maintainer = bindings.roles.maintainer!;
  maintainer.harness = "claude";
  maintainer.conversations.claude = "20000000-0000-4000-8000-000000000001";
  bindings.roles["first/reviewer"] = {
    ...maintainer,
    address: "first/reviewer",
    role: "reviewer",
  };
  const [session] = plan(bindings, { roles: ["maintainer"], settings: workspaceDefaults }, [], []);
  assert.equal(session?.title, "first / maintainer");
  assert.equal(session?.name, "ada-maintainer");
  assert.equal(session?.cwd, "/fixture/project-a");
  assert.equal(session?.id, maintainer.conversations.claude);
});

test("Vibe launch uses its native ID and supported approval mode without Remote Control", () => {
  const id = "12345678-1234-1234-1234-123456789abc";
  const target = { role: "ops", harness: "mistral" as const, mode: "auto" as const, id, cwd: root };
  assert.deepEqual(launchArgs(target, socket), [
    "vibe",
    "--resume",
    id,
    "--approval-policy",
    "smart-approve",
    "--workdir",
    root,
  ]);
  assert.deepEqual(launchArgs({ ...target, create: true, mode: "bypass" }, socket), [
    "vibe",
    "--session-id",
    id,
    "--approval-policy",
    "auto-approve",
    "--workdir",
    root,
  ]);
  assert.deepEqual(identity(socket, launchArgs(target, socket)), {
    harness: "mistral",
    id,
    remoteRequested: false,
    mode: "auto",
  });
  assert.equal(
    identity(socket, ["vibe-rs", "--resume", id, "--approval-policy", "auto-approve"])?.mode,
    "bypass",
  );
  assert.equal(
    readWorkspaceSettings(root, () =>
      JSON.stringify({ schema: 6, harnesses: { mistral: { mode: "bypass" } } }),
    ).mistral.mode,
    "bypass",
  );
});

test("Vibe argv is a candidate until exact native pane, process start and cwd are corroborated", () => {
  const bindings = structuredClone(roleList);
  const entry = bindings.roles.ops!;
  const current = "12345678-1234-1234-1234-123456789abc";
  entry.harness = "mistral";
  entry.conversations.mistral = current;
  const frontend: ProcessInfo = {
    harness: "mistral",
    id: current,
    pid: 42,
    startTime: "888",
    cwd: root,
    mode: "auto",
  };
  const pane: Pane = {
    pane: "%1",
    session: "mistral-workspace",
    name: "ops",
    role: "ops",
    harness: "mistral",
    id: current,
    marker: marker(bindings.revision, "ops", "mistral", current),
    frontends: [frontend],
  };
  const observe = () =>
    plan(bindings, { roles: ["ops"], settings: workspaceDefaults }, [pane], [frontend])[0]!;
  assert.equal(observe().state, "blocked");
  entry.mistralSession = {
    nativeId: current,
    cwd: root,
    pid: 42,
    startTime: "888",
  };
  assert.equal(observe().state, "live");
  frontend.id = "87654321-1234-1234-1234-123456789abc"; // stale argv after /clear
  assert.equal(observe().state, "live");
  entry.mistralSession.startTime = "889";
  assert.equal(observe().state, "blocked");
  entry.mistralSession.startTime = "888";
  entry.mistralSession.cwd = "/other";
  assert.equal(observe().state, "blocked");
  entry.mistralSession = null;
  const prior = frontend.id!;
  const dead = {
    ...pane,
    id: prior,
    marker: marker(bindings.revision, "ops", "mistral", prior),
    dead: true,
    frontends: [],
  };
  const elsewhere = {
    ...pane,
    pane: "%9",
    session: "unrelated",
    name: "elsewhere",
    frontends: [frontend],
  };
  const options = { roles: ["ops"], settings: workspaceDefaults };
  assert.equal(plan(bindings, options, [dead, elsewhere], [frontend])[0]?.state, "blocked");
  assert.equal(plan(bindings, options, [dead], [])[0]?.state, "dead");
});
