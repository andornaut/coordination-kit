import assert from "node:assert/strict";

import { test } from "vitest";

import { normaliseRoleList, readRoleList } from "./coordination-cli.ts";
import { appForRole, launchArgs, marker, plan, sessionName } from "./session-plan.ts";
import { launchSession, markPane } from "./sessions.ts";
import { coordinationKit, roleEntry } from "./testing/coordination-kit.ts";
import type { Pane, ProcessInfo, Session, SessionSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

const root = "/fixture";
const socket = "/tmp/control.sock";
// Resolved settings, as readWorkspaceSettings returns them for a root named "workspace".
const workspaceDefaults: SessionSettings = {
  tmux: { namespace: "workspace" },
  claude: { remoteControl: true, remoteControlTitlePrefix: undefined },
};
const roles = ["maintainer", "other/editor", "ops"];
const apps: Record<string, string> = { maintainer: "first", "other/editor": "second" };
const paths: Record<string, string> = { first: "/fixture/project-a", second: "/fixture/project-b" };
const shorts: Record<string, string> = { first: "ada", second: "second" };
const roleList = normaliseRoleList({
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
      brief: null,
    })),
    { app: "ops", path: root, branch: "main", short: "ops", brief: null },
  ],
  roles: roles.map((role, index) =>
    roleEntry(role, {
      ...(apps[role]
        ? { app: apps[role], short: shorts[apps[role]], role: role.split("/").at(-1) }
        : {}),
      worktree: `/fixture/edits/${index}`,
      cwd: paths[apps[role] ?? ""] ?? root,
      conversations: {
        codex: `10000000-0000-4000-8000-00000000000${index}`,
      },
    }),
  ),
});

test("uses exact app membership and names sessions after app short names", () => {
  const settings = { ...workspaceDefaults, tmux: { namespace: "team" } };
  const sessions = plan(roleList, { roles, settings }, [], []);
  assert.deepEqual(
    sessions.map(({ appId, cwd, name, role, tmuxSession, worktree }) => ({
      role,
      appId,
      cwd,
      worktree,
      tmuxSession,
      name,
    })),
    [
      {
        role: "maintainer",
        appId: "first",
        cwd: "/fixture/project-a",
        worktree: "/fixture/edits/0",
        tmuxSession: "codex-team",
        name: "ada-maintainer",
      },
      {
        role: "ops",
        appId: null,
        cwd: "/fixture",
        worktree: "/fixture/edits/2",
        tmuxSession: "codex-team",
        name: "ops",
      },
      {
        role: "other/editor",
        appId: "second",
        cwd: "/fixture/project-b",
        worktree: "/fixture/edits/1",
        tmuxSession: "codex-team",
        name: "second-editor",
      },
    ],
  );
  const editor = roleList.roles["other/editor"]!;
  assert.equal(sessionName(editor), "second-editor");
  assert.equal(appForRole(editor), "second");
  assert.equal(appForRole(roleList.roles.ops!), null);
});

test("a single-role app's session is its short name and a named role's is short-role", () => {
  // The fixture port lists every app, kits and the workspace role included.
  const ck = coordinationKit({
    revision: 1,
    roles: [
      roleEntry("delivery-kit", { cwd: "/games/.worktrees/default" }),
      roleEntry("games-workspace", { cwd: "/games/.worktrees/default" }),
      roleEntry("archies-dog-walks/tech", {
        app: "archies-dog-walks",
        short: "archie",
        role: "tech",
        cwd: "/archies-dog-walks/.worktrees/tech",
      }),
    ],
  });
  const games = readRoleList({ ck }, "/games");
  assert.deepEqual(JSON.parse(String(ck("/games", ["role", "list"]).stdout)).apps, [
    {
      app: "delivery-kit",
      name: "delivery-kit",
      path: "/games",
      branch: "main",
      short: "delivery-kit",
      brief: null,
    },
    {
      app: "games-workspace",
      name: "games-workspace",
      path: "/games",
      branch: "main",
      short: "games-workspace",
      brief: null,
    },
    {
      app: "archies-dog-walks",
      name: "archies-dog-walks",
      path: "/archies-dog-walks",
      branch: "main",
      short: "archie",
      brief: null,
    },
  ]);
  assert.deepEqual(Object.values(games.roles).map(sessionName), [
    "delivery-kit",
    "games-workspace",
    "archie-tech",
  ]);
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

test("reads schema 3 settings with defaults for every key but the schema", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  const notify = ["games-workspace"];
  assert.deepEqual(settings({ schema: 3, delivery: { managed: true, notify } }), {
    tmux: { namespace: "workspace" },
    claude: { remoteControl: true, remoteControlTitlePrefix: undefined },
    deliveryManaged: true,
    deliveryNotify: notify,
  });
  const defaults = settings({ schema: 3 });
  assert.equal(defaults.deliveryManaged, false);
  assert.deepEqual(defaults.deliveryNotify, []);
  assert.deepEqual(settings({ schema: 3, tmux: {}, claude: {}, delivery: {} }), defaults);
  assert.deepEqual(
    settings({
      schema: 3,
      tmux: { namespace: "games" },
      claude: { remoteControl: false, remoteControlTitlePrefix: "games" },
    }),
    {
      tmux: { namespace: "games" },
      claude: { remoteControl: false, remoteControlTitlePrefix: "games" },
      deliveryManaged: false,
      deliveryNotify: [],
    },
  );
});

test("rejects other schemas, unknown keys and invalid values", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  for (const old of [{}, { schema: 1, delivery: { startup: "coordinator" } }, { schema: 4 }]) {
    assert.throws(() => settings(old), /schema must be 3/);
  }
  assert.throws(
    () => readWorkspaceSettings("/workspace", () => "{"),
    /\/workspace\/workspace-kit\.json: invalid JSON: /,
  );
  // A schema 2 file, or any sessions key, names each old key's place in schema 3.
  for (const old of [
    { schema: 2 },
    { schema: 2, sessions: { namespace: "games", claudeRemoteControl: false } },
    { schema: 3, sessions: {} },
    { schema: 2, sessions: { windows: { maintainer: "ada-tech" } } },
    { schema: 2, sessions: { remoteControl: false, claudeModel: "opus" } },
  ]) {
    assert.throws(
      () => settings(old),
      new RegExp(
        "schema 2 and sessions are no longer supported; convert to schema 3: " +
          'set "schema": 3, move sessions\\.namespace to tmux\\.namespace, ' +
          "sessions\\.claudeRemoteControl \\(or the older sessions\\.remoteControl\\) to " +
          "claude\\.remoteControl and sessions\\.claudeRemoteControlTitlePrefix to " +
          "claude\\.remoteControlTitlePrefix, then delete sessions",
      ),
    );
  }
  assert.throws(
    () => settings({ schema: 3, deliveryStartup: "coordinator" }),
    /unknown settings deliveryStartup/,
  );
  assert.throws(() => settings({ schema: 3, roles: {} }), /unknown settings roles/);
  assert.throws(
    () => settings({ schema: 3, delivery: { startup: "coordinator" } }),
    /only managed/,
  );
  assert.throws(() => settings({ schema: 3, delivery: null }), /delivery must contain/);
  assert.throws(
    () => settings({ schema: 3, delivery: { managed: "coordinator" } }),
    /delivery\.managed must be true or false/,
  );
  assert.throws(
    () => settings({ schema: 3, delivery: { sshAgent: "checkout" } }),
    /delivery\.sshAgent is no longer supported; delete it\. .* without SSH_AUTH_SOCK/,
  );
  assert.throws(
    () => settings({ schema: 3, delivery: { notify: ["a", "a"] } }),
    /delivery\.notify must be a list of distinct addresses/,
  );
  for (const tmux of [null, { windows: {} }]) {
    assert.throws(() => settings({ schema: 3, tmux }), /tmux must contain only namespace/);
  }
  for (const claude of [null, { model: "opus" }, { claudeRemoteControl: false }]) {
    assert.throws(
      () => settings({ schema: 3, claude }),
      /claude must contain only remoteControl and remoteControlTitlePrefix/,
    );
  }
  assert.throws(
    () => settings({ schema: 3, claude: { remoteControl: "yes" } }),
    /claude\.remoteControl must be true or false/,
  );
  assert.throws(
    () => settings({ schema: 3, briefs: {} }),
    /briefs is no longer supported; delete it\. .* <brief root>\/<app id>\.md, .* <brief root>\/<role>\.md/,
  );
});

test("settings apply the tmux name rule to the namespace", () => {
  const settings = (root: string, tmux: unknown = {}) =>
    readWorkspaceSettings(root, () => JSON.stringify({ schema: 3, tmux })).tmux;
  assert.throws(
    () => settings("/workspace", { namespace: "my.app" }),
    /invalid tmux\.namespace: use letters, digits, hyphens or underscores/,
  );
  const inferred = settings("/srv/my.app");
  assert.equal(inferred.namespace, "my-app");
  assert.equal(settings("/srv/.app").namespace, "workspace");
});

test("rejects duplicate launch targets", () => {
  const colliding = structuredClone(roleList);
  colliding.apps.ops!.short = "ada-maintainer";
  colliding.roles.ops!.short = "ada-maintainer";
  assert.throws(
    () => plan(colliding, { roles, settings: workspaceDefaults }, [], []),
    /Duplicate launch target codex-workspace:ada-maintainer/,
  );
});

test("ignores role names in other namespaces but preserves exact or ambiguous frontends", () => {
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

test("uses normal harness permission modes and explicit Claude features", () => {
  const session = {
    role: "maintainer",
    name: "maintainer-window",
    id: roleList.roles.maintainer!.conversations.codex,
    cwd: "/fixture/project-a",
  };
  assert.deepEqual(launchArgs({ ...session, harness: "codex" }, socket), [
    "codex",
    "resume",
    "--remote",
    `unix://${socket}`,
    "-C",
    session.cwd,
    session.id,
  ]);
  const defaults = ["claude", "--resume", session.id, "--name", session.name];
  assert.deepEqual(launchArgs({ ...session, harness: "claude" }, socket), defaults);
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
      session.name,
      "--mcp-config",
      "/fixture/channel.json",
      "--dangerously-load-development-channels",
      "server:coordination",
    ],
  );
});

test("a workspace prefix changes only the explicit Claude Remote Control title", () => {
  const bindings = structuredClone(roleList);
  const id = "20000000-0000-4000-8000-000000000001";
  bindings.roles.maintainer!.harness = "claude";
  bindings.roles.maintainer!.conversations.claude = id;
  const readSettings = (claude = {}) =>
    readWorkspaceSettings(root, () =>
      JSON.stringify({
        schema: 3,
        tmux: { namespace: "games" },
        claude: { remoteControlTitlePrefix: "games-workspace", ...claude },
      }),
    );
  const select = (settings: SessionSettings, panes: Pane[] = [], processes: ProcessInfo[] = []) =>
    plan(bindings, { roles: ["maintainer", "ops"], settings }, panes, processes);
  const settings = readSettings();
  const [claude, codex] = select(settings) as [Session, Session];
  const localArgs = ["claude", "--resume", id, "--name", "ada-maintainer"];
  assert.equal(claude.tmuxSession, "claude-games");
  assert.equal(claude.name, "ada-maintainer");
  assert.equal(claude.effectiveHarness, "claude");
  assert.deepEqual(launchArgs(claude, socket), [
    ...localArgs,
    "--remote-control",
    "games-workspace: ada-maintainer",
  ]);
  const [plainClaude, plainCodex] = select(
    readSettings({ remoteControlTitlePrefix: undefined }),
  ) as [Session, Session];
  assert.deepEqual(launchArgs(plainClaude, socket), [
    ...localArgs,
    "--remote-control",
    "ada-maintainer",
  ]);
  assert.equal(claude.marker, plainClaude.marker);
  assert.equal(claude.remoteControl, true);
  assert.equal(claude.remoteControlTitle, "games-workspace: ada-maintainer");
  // Codex attaches to the control socket; Remote Control is not part of its session.
  assert.equal(codex.harness, "codex");
  assert.equal(Object.hasOwn(codex, "remoteControl"), false);
  assert.equal(Object.hasOwn(codex, "remoteControlTitle"), false);
  assert.deepEqual(codex, plainCodex);
  const [localClaude, localCodex] = select(readSettings({ remoteControl: false })) as [
    Session,
    Session,
  ];
  assert.deepEqual(launchArgs(localClaude, socket), localArgs);
  assert.deepEqual(localCodex, codex);
  assert.throws(
    () => readSettings({ remoteControlTitlePrefix: "--resume" }),
    /invalid claude\.remoteControlTitlePrefix: start with a letter or digit/,
  );

  const frontend = { harness: "claude", id, cwd: claude.cwd };
  const pane = {
    pane: "%8",
    session: claude.tmuxSession,
    name: claude.name,
    role: claude.role,
    harness: claude.harness,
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
