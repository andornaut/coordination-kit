import assert from "node:assert/strict";
import { test } from "node:test";
import { normaliseRoleList } from "../scripts/coordination-cli.mjs";
import {
  appForRole,
  launchArgs,
  marker,
  plan,
  windowName,
} from "../scripts/session-plan.mjs";
import { markPane, resumeSlot } from "../scripts/sessions.mjs";
import {
  loadLayout,
  readWorkspaceSettings,
} from "../scripts/workspace-settings.mjs";
import { roleEntry } from "./fixtures/coordination-kit.mjs";

const root = "/fixture";
const socket = "/tmp/control.sock";
const roles = ["maintainer", "other/editor", "ops"];
const apps = { maintainer: "first", "other/editor": "second" };
const paths = { first: "project-a", second: "project-b" };
const roleList = normaliseRoleList({
  revision: 3,
  roles: roles.map((role, index) =>
    roleEntry(role, {
      app: apps[role] ?? null,
      worktree: `edits/${index}`,
      cwd: paths[apps[role]] ?? ".",
      conversations: {
        codex: `10000000-0000-4000-8000-00000000000${index}`,
      },
    }),
  ),
});
const config = {
  apps: { first: { path: "project-a" }, second: { path: "project-b" } },
};

test("uses exact app membership and independent workspace presentation", () => {
  const settings = {
    namespace: "team",
    windows: { "other/editor": "editor" },
  };
  const slots = plan(root, roleList, { roles, config, settings }, [], []);
  assert.deepEqual(
    slots.map(({ role, appId, cwd, worktree, session, name }) => ({
      role,
      appId,
      cwd,
      worktree,
      session,
      name,
    })),
    [
      {
        role: "maintainer",
        appId: "first",
        cwd: "/fixture/project-a",
        worktree: "/fixture/edits/0",
        session: "codex-team",
        name: "app_first_maintainer",
      },
      {
        role: "ops",
        appId: null,
        cwd: "/fixture",
        worktree: "/fixture/edits/2",
        session: "codex-team",
        name: "role_ops",
      },
      {
        role: "other/editor",
        appId: "second",
        cwd: "/fixture/project-b",
        worktree: "/fixture/edits/1",
        session: "codex-team",
        name: "editor",
      },
    ],
  );
  const editor = roleList.roles["other/editor"];
  assert.equal(windowName(config, editor), "app_second_other_editor");
  assert.equal(appForRole(config, editor), "second");
  assert.equal(
    appForRole({ apps: {} }, editor),
    null,
    "an app outside the configuration is a workspace role",
  );
});

test("reads app paths from coordination-kit.json and requires registered role names", () => {
  const layout = (source) =>
    loadLayout(root, (file) => {
      assert.equal(file, "/fixture/coordination-kit.json");
      return JSON.stringify(source);
    });
  assert.deepEqual(layout({ schema: 1, apps: { first: { path: "a" } } }), {
    root,
    configFile: "/fixture/coordination-kit.json",
    config: { apps: { first: { path: "a" } } },
    varDir: "/fixture/.coordination-kit",
    handoffsDir: "/fixture/.coordination-kit/handoffs",
  });
  const project = { schema: 1, project: { id: "solo", roles: ["dev"] } };
  assert.deepEqual(layout(project).config.apps, {});
  assert.deepEqual(layout({ ...project, events: {} }).config.apps, {
    solo: { path: "." },
  });
  assert.throws(() => layout({ schema: 1 }), /canonical apps or project/);
  assert.throws(
    () => layout({ apps: { first: { path: 1 } } }),
    /invalid path for app first/,
  );
  assert.throws(
    () =>
      loadLayout(root, () => {
        throw Object.assign(new Error("absent"), { code: "ENOENT" });
      }),
    /coordination-kit\.json: missing/,
  );
  assert.throws(
    () =>
      readWorkspaceSettings(root, () =>
        JSON.stringify({ sessions: { roleAliases: { former: "ops" } } }),
      ),
    /registered role keys/,
  );
});

test("requires an exact registered role while preserving the existing pane binding", () => {
  const settings = { windows: { ops: "workspace" } };
  assert.throws(
    () => plan(root, roleList, { roles: ["former-operator"], config }, [], []),
    /no registered role named/,
  );

  const id = roleList.roles.ops.conversations.codex;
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
  const slots = plan(
    root,
    roleList,
    {
      roles: ["ops"],
      config,
      settings,
    },
    [pane],
    [frontend],
  );
  const [slot] = slots;
  assert.equal(slot.state, "live");
  assert.equal(slot.pane, "%8");
  assert.equal(slot.marker, marker(roleList.revision, "ops", "codex", id));
  assert.equal(slot.role, "ops");
  const calls = [];
  markPane(slot, undefined, (args) => calls.push(args));
  assert.deepEqual(calls[0], [
    "set-option",
    "-p",
    "-t",
    "%8",
    "@session-role",
    "ops",
  ]);
});

test("reads schema 1 delivery settings with the same defaults and values as flat settings", () => {
  const settings = (metadata) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  const startup = { example: "coordinator", elsewhere: "external" };
  assert.deepEqual(
    settings({ schema: 1, delivery: { startup, sshAgent: "checkout" } }),
    settings({ deliveryStartup: startup, deliverySshAgent: "checkout" }),
  );
  assert.deepEqual(settings({ schema: 1, delivery: {} }), settings({}));
  assert.deepEqual(settings({ schema: 1 }), settings({}));
  assert.equal(
    settings({ schema: 1, delivery: { startup } }).deliverySshAgent,
    "inherit",
  );
});

test("rejects invalid and mixed delivery settings before normalizing them", () => {
  const settings = (metadata) =>
    readWorkspaceSettings("/workspace", () => JSON.stringify(metadata));
  for (const flat of [{ deliveryStartup: {} }, { deliverySshAgent: "inherit" }])
    assert.throws(
      () => settings({ schema: 1, delivery: {}, ...flat }),
      /mixed flat and nested delivery settings/,
    );
  assert.throws(() => settings({ delivery: {} }), /delivery requires schema 1/);
  assert.throws(
    () => settings({ schema: 2, delivery: {} }),
    /unsupported schema/,
  );
  assert.throws(
    () => settings({ schema: 1, delivery: null }),
    /delivery must contain/,
  );
  assert.throws(
    () => settings({ schema: 1, delivery: { startup: [] } }),
    /delivery\.startup/,
  );
  assert.throws(
    () => settings({ schema: 1, delivery: { startup: { example: "other" } } }),
    /invalid delivery startup mode for example/,
  );
  assert.throws(
    () => settings({ schema: 1, delivery: { sshAgent: null } }),
    /invalid delivery\.sshAgent/,
  );
});

test("rejects duplicate launch targets", () => {
  assert.throws(
    () =>
      plan(
        root,
        roleList,
        {
          roles,
          config,
          settings: { windows: { maintainer: "one", ops: "one" } },
        },
        [],
        [],
      ),
    /Duplicate launch target codex-workspace:one/,
  );
});

test("ignores role names in other namespaces but preserves exact or ambiguous frontends", () => {
  const options = { roles: ["maintainer"], config };
  const nativeId = roleList.roles.maintainer.conversations.codex;
  const other = {
    pane: "%1",
    role: "maintainer",
    harness: "codex",
    id: roleList.roles.ops.conversations.codex,
    session: "codex-other",
    name: "app_first_maintainer",
    dead: false,
    frontends: [],
  };
  assert.equal(plan(root, roleList, options, [other], [])[0].state, "missing");
  const owner = {
    harness: "codex",
    id: nativeId,
    cwd: "/fixture/project-a",
    remoteRequested: true,
  };
  assert.match(
    plan(root, roleList, options, [other], [owner])[0].reason,
    /outside a verified live pane/,
  );
  const pane = { ...other, id: nativeId, frontends: [owner] };
  assert.equal(plan(root, roleList, options, [pane], [owner])[0].state, "live");
  assert.match(
    plan(root, roleList, options, [pane], [owner, owner])[0].reason,
    /Multiple candidate panes or frontend processes/,
  );
  assert.equal(
    plan(root, roleList, options, [{ ...pane, role: "ops" }], [owner])[0].state,
    "blocked",
  );
});

test("uses normal harness permission modes and explicit Claude features", () => {
  const slot = {
    role: "maintainer",
    name: "maintainer-window",
    id: roleList.roles.maintainer.conversations.codex,
    cwd: "/fixture/project-a",
  };
  assert.deepEqual(launchArgs({ ...slot, harness: "codex" }, socket), [
    "codex",
    "resume",
    "--remote",
    `unix://${socket}`,
    "-C",
    slot.cwd,
    slot.id,
  ]);
  const defaults = ["claude", "--resume", slot.id, "--name", slot.name];
  assert.deepEqual(
    launchArgs({ ...slot, harness: "claude" }, socket),
    defaults,
  );
  assert.deepEqual(
    launchArgs(
      {
        ...slot,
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
      slot.name,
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
  bindings.roles.maintainer.harness = "claude";
  bindings.roles.maintainer.conversations.claude = id;
  const readSettings = (overrides = {}) =>
    readWorkspaceSettings(root, () =>
      JSON.stringify({
        sessions: {
          namespace: "games",
          windows: { maintainer: "ada-tech" },
          claudeRemoteControlTitlePrefix: "games-workspace",
          ...overrides,
        },
      }),
    ).sessions;
  const select = (settings, panes = [], processes = []) =>
    plan(
      root,
      bindings,
      { config, roles: ["maintainer", "ops"], settings },
      panes,
      processes,
    );
  const settings = readSettings();
  const [claude, codex] = select(settings);
  const localArgs = ["claude", "--resume", id, "--name", "ada-tech"];
  assert.equal(claude.session, "claude-games");
  assert.equal(claude.name, "ada-tech");
  assert.equal(claude.effectiveHarness, "claude");
  assert.deepEqual(launchArgs(claude, socket), [
    ...localArgs,
    "--remote-control",
    "games-workspace: ada-tech",
  ]);
  const [plainClaude, plainCodex] = select(
    readSettings({ claudeRemoteControlTitlePrefix: undefined }),
  );
  assert.deepEqual(launchArgs(plainClaude, socket), [
    ...localArgs,
    "--remote-control",
    "ada-tech",
  ]);
  assert.equal(claude.marker, plainClaude.marker);
  assert.deepEqual(codex, plainCodex);
  assert.deepEqual(
    launchArgs(select(readSettings({ remoteControl: false }))[0], socket),
    localArgs,
  );
  assert.throws(
    () => readSettings({ claudeRemoteControlTitlePrefix: "--resume" }),
    /invalid Claude Remote Control title prefix/,
  );

  const frontend = { harness: "claude", id, cwd: claude.cwd };
  const pane = {
    pane: "%8",
    session: claude.session,
    name: claude.name,
    role: claude.role,
    harness: claude.harness,
    id,
    dead: false,
    frontends: [frontend],
  };
  const [live] = select(settings, [pane], [frontend]);
  assert.equal(live.state, "live");
  assert.equal(
    resumeSlot(live, socket, undefined, () => assert.fail("tmux was called"))
      .action,
    "preserved",
  );
  const [inactive] = select(settings, [{ ...pane, dead: true, frontends: [] }]);
  assert.deepEqual(inactive, { ...claude, state: "dead", pane: "%8" });
});
