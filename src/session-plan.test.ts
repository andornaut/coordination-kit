import assert from "node:assert/strict";

import { test } from "vitest";

import { normaliseRoleList, readRoleList } from "./coordination-cli.ts";
import {
  appForRole,
  launchArgs,
  marker,
  plan,
  sessionNamespace,
  windowName,
} from "./session-plan.ts";
import { launchSession, markPane } from "./sessions.ts";
import { coordinationKit, roleEntry } from "./testing/coordination-kit.ts";
import type { Pane, ProcessInfo, Session, SessionSettings } from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

const root = "/fixture";
const socket = "/tmp/control.sock";
const roles = ["maintainer", "other/editor", "ops"];
const apps: Record<string, string> = { maintainer: "first", "other/editor": "second" };
const paths: Record<string, string> = { first: "/fixture/project-a", second: "/fixture/project-b" };
const roleList = normaliseRoleList({
  revision: 3,
  root,
  stateDir: "/fixture/.coordination-kit",
  codexControlSocket: socket,
  apps: [
    ...Object.entries(paths).map(([app, path]) => ({ app, path })),
    { app: "ops", path: null },
  ],
  roles: roles.map((role, index) =>
    roleEntry(role, {
      ...(apps[role] ? { app: apps[role], role: role.split("/").at(-1) } : {}),
      worktree: `/fixture/edits/${index}`,
      cwd: paths[apps[role] ?? ""] ?? root,
      conversations: {
        codex: `10000000-0000-4000-8000-00000000000${index}`,
      },
    }),
  ),
});

test("uses exact app membership and independent workspace presentation", () => {
  const settings = {
    namespace: "team",
    windows: { "other/editor": "editor" },
  };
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
        name: "app_first_maintainer",
      },
      {
        role: "ops",
        appId: null,
        cwd: "/fixture",
        worktree: "/fixture/edits/2",
        tmuxSession: "codex-team",
        name: "role_ops",
      },
      {
        role: "other/editor",
        appId: "second",
        cwd: "/fixture/project-b",
        worktree: "/fixture/edits/1",
        tmuxSession: "codex-team",
        name: "editor",
      },
    ],
  );
  const editor = roleList.roles["other/editor"]!;
  assert.equal(windowName(editor), "app_second_other_editor");
  assert.equal(appForRole(editor), "second");
  assert.equal(appForRole(roleList.roles.ops!), null);
});

test("kits, the workspace role and game roles keep their window names", () => {
  // The fixture port lists every app, kits and the workspace role included.
  const ck = coordinationKit({
    revision: 1,
    roles: [
      roleEntry("delivery-kit", { cwd: "/games" }),
      roleEntry("games-workspace", { cwd: "/games" }),
      roleEntry("archies-dog-walks/tech", {
        app: "archies-dog-walks",
        role: "tech",
        cwd: "/archies-dog-walks",
      }),
    ],
  });
  const games = readRoleList({ ck }, "/games");
  assert.deepEqual(JSON.parse(String(ck("/games", ["role", "list"]).stdout)).apps, [
    { app: "delivery-kit", path: null },
    { app: "games-workspace", path: null },
    { app: "archies-dog-walks", path: "/archies-dog-walks" },
  ]);
  const names = (settings?: SessionSettings) =>
    Object.values(games.roles).map((entry) => windowName(entry, settings));
  assert.deepEqual(names(), [
    "role_delivery-kit",
    "role_games-workspace",
    "app_archies-dog-walks_archies-dog-walks_tech",
  ]);
  const windows = {
    "delivery-kit": "delivery-kit",
    "games-workspace": "games-workspace",
    "archies-dog-walks/tech": "archie-tech",
  };
  assert.deepEqual(names({ windows }), ["delivery-kit", "games-workspace", "archie-tech"]);
});

test("requires an exact registered role while preserving the existing pane binding", () => {
  const settings = { windows: { ops: "workspace" } };
  assert.throws(
    () => plan(roleList, { roles: ["former-operator"] }, [], []),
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
    name: "workspace",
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

test("reads schema 2 settings with defaults for every key but the schema", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  const notify = ["games-workspace"];
  const briefs = { protocol: ["Preserve fixture work."] };
  assert.deepEqual(
    settings({ schema: 2, delivery: { managed: true, sshAgent: "checkout", notify }, briefs }),
    {
      sessions: {
        namespace: "workspace",
        windows: {},
        remoteControl: true,
        claudeRemoteControlTitlePrefix: undefined,
        claudeModel: undefined,
      },
      deliveryManaged: true,
      deliverySshAgent: "checkout",
      deliveryNotify: notify,
      briefs,
    },
  );
  const defaults = settings({ schema: 2 });
  assert.equal(defaults.deliveryManaged, false);
  assert.equal(defaults.deliverySshAgent, "inherit");
  assert.deepEqual(defaults.deliveryNotify, []);
  assert.deepEqual(defaults.briefs, {});
  assert.deepEqual(settings({ schema: 2, delivery: {}, sessions: {} }), defaults);
});

test("rejects other schemas, unknown keys and invalid values", () => {
  const settings = (metadata: unknown) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  for (const old of [
    {},
    { schema: 1, delivery: { startup: "coordinator" } },
    { deliveryStartup: "coordinator" },
  ]) {
    assert.throws(() => settings(old), /schema must be 2/);
  }
  assert.throws(
    () => settings({ schema: 2, deliveryStartup: "coordinator" }),
    /unknown settings deliveryStartup/,
  );
  assert.throws(
    () => settings({ schema: 2, delivery: { startup: "coordinator" } }),
    /only managed/,
  );
  assert.throws(() => settings({ schema: 2, delivery: null }), /delivery must contain/);
  assert.throws(
    () => settings({ schema: 2, delivery: { managed: "coordinator" } }),
    /delivery\.managed must be true or false/,
  );
  assert.throws(
    () => settings({ schema: 2, delivery: { sshAgent: null } }),
    /delivery\.sshAgent must be/,
  );
  assert.throws(
    () => settings({ schema: 2, delivery: { notify: ["a", "a"] } }),
    /delivery\.notify must be a list of distinct addresses/,
  );
  for (const key of ["claudeChannel", "roleAliases"]) {
    assert.throws(
      () => settings({ schema: 2, sessions: { [key]: "x" } }),
      new RegExp(`unknown session settings ${key}`),
    );
  }
  assert.throws(() => settings({ schema: 2, roles: {} }), /unknown settings roles/);
  assert.throws(
    () => settings({ schema: 2, briefs: { schema: 1 } }),
    /briefs: Unknown role catalog keys: schema/,
  );
});

test("settings apply the tmux name rule to the namespace and window names", () => {
  const settings = (root: string, sessions: unknown = {}) =>
    readWorkspaceSettings(root, () => JSON.stringify({ schema: 2, sessions })).sessions;
  assert.throws(
    () => settings("/workspace", { namespace: "my.app" }),
    /invalid sessions\.namespace: use letters, digits, hyphens or underscores/,
  );
  assert.throws(
    () => settings("/workspace", { windows: { maintainer: "ada.tech" } }),
    /invalid sessions\.windows name for maintainer/,
  );
  const inferred = settings("/srv/my.app");
  assert.equal(inferred.namespace, "my-app");
  assert.equal(sessionNamespace(inferred), "my-app");
  assert.equal(settings("/srv/.app").namespace, "workspace");
});

test("rejects duplicate launch targets", () => {
  assert.throws(
    () =>
      plan(
        roleList,
        {
          roles,
          settings: { windows: { maintainer: "one", ops: "one" } },
        },
        [],
        [],
      ),
    /Duplicate launch target codex-workspace:one/,
  );
});

test("ignores role names in other namespaces but preserves exact or ambiguous frontends", () => {
  const options = { roles: ["maintainer"] };
  const nativeId = roleList.roles.maintainer!.conversations.codex;
  const other = {
    pane: "%1",
    role: "maintainer",
    harness: "codex",
    id: roleList.roles.ops!.conversations.codex,
    session: "codex-other",
    name: "app_first_maintainer",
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
        claudeModel: "opus",
        channelConfig: "/fixture/channel.json",
        channelServer: "coordination",
      },
      socket,
    ),
    [
      ...defaults,
      "--remote-control",
      session.name,
      "--model",
      "opus",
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
  const readSettings = (overrides = {}) =>
    readWorkspaceSettings(root, () =>
      JSON.stringify({
        schema: 2,
        sessions: {
          namespace: "games",
          windows: { maintainer: "ada-tech" },
          claudeRemoteControlTitlePrefix: "games-workspace",
          ...overrides,
        },
      }),
    ).sessions;
  const select = (settings: SessionSettings, panes: Pane[] = [], processes: ProcessInfo[] = []) =>
    plan(bindings, { roles: ["maintainer", "ops"], settings }, panes, processes);
  const settings = readSettings();
  const [claude, codex] = select(settings) as [Session, Session];
  const localArgs = ["claude", "--resume", id, "--name", "ada-tech"];
  assert.equal(claude.tmuxSession, "claude-games");
  assert.equal(claude.name, "ada-tech");
  assert.equal(claude.effectiveHarness, "claude");
  assert.deepEqual(launchArgs(claude, socket), [
    ...localArgs,
    "--remote-control",
    "games-workspace: ada-tech",
  ]);
  const [plainClaude, plainCodex] = select(
    readSettings({ claudeRemoteControlTitlePrefix: undefined }),
  ) as [Session, Session];
  assert.deepEqual(launchArgs(plainClaude, socket), [...localArgs, "--remote-control", "ada-tech"]);
  assert.equal(claude.marker, plainClaude.marker);
  assert.deepEqual(codex, plainCodex);
  assert.deepEqual(
    launchArgs(select(readSettings({ remoteControl: false }))[0]!, socket),
    localArgs,
  );
  assert.throws(
    () => readSettings({ claudeRemoteControlTitlePrefix: "--resume" }),
    /invalid Claude Remote Control title prefix/,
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
