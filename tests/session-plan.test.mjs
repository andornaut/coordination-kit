import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appForRole,
  launchArgs,
  marker,
  plan,
  resolveSessionRole,
  windowName,
} from "../scripts/session-plan.mjs";
import { markPane, resumeSlot } from "../scripts/sessions.mjs";
import { readWorkspaceSettings } from "../scripts/workspace-settings.mjs";

const root = "/fixture";
const socket = "/tmp/control.sock";
const roles = ["maintainer", "other/editor", "ops"];
const registry = {
  revision: 3,
  harness: "codex",
  host: { root: "." },
  roles: Object.fromEntries(
    roles.map((role, index) => [
      role,
      {
        worktree: `edits/${index}`,
        conversations: {
          codex: `10000000-0000-4000-8000-00000000000${index}`,
        },
      },
    ]),
  ),
};
const config = {
  apps: {
    first: { name: "Team Project", path: "project-a", roles: ["maintainer"] },
    second: {
      name: "Team Service",
      path: "project-b",
      roles: ["other/editor"],
    },
  },
};

test("uses exact app membership and independent workspace presentation", () => {
  const settings = {
    namespace: "team",
    windows: { "other/editor": "editor" },
    roleAliases: { "former-operator": "ops" },
  };
  const slots = plan(
    root,
    registry,
    { roles: [...roles, "former-operator"], config, settings },
    [],
    [],
  );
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
  assert.equal(
    resolveSessionRole(registry, "ops", { roleAliases: { ops: "maintainer" } }),
    "ops",
  );
  assert.equal(windowName(config, "other/editor"), "app_second_other_editor");
  assert.equal(
    appForRole({ games: { old: { roles: ["builder"] } } }, "old/builder"),
    "old",
  );
});

test("publishes the renamed address without changing an exact existing pane binding", () => {
  const settings = {
    windows: { ops: "workspace" },
    roleAliases: {
      ops: "workspace-coordinator",
      "workspace-coordinator": "ops",
      "former-operator": "ops",
      editor: "other/editor",
    },
  };
  assert.equal(
    resolveSessionRole(registry, "workspace-coordinator", settings),
    "ops",
  );
  const published = structuredClone(registry);
  published.revision++;
  published.roles.ops.publicName = "workspace-coordinator";
  for (const retired of ["ops", "former-operator"])
    assert.throws(
      () => resolveSessionRole(published, retired, settings),
      /no registered role named/,
    );
  assert.equal(
    resolveSessionRole(published, "editor", settings),
    "other/editor",
  );

  const id = registry.roles.ops.conversations.codex;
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
    published,
    {
      roles: ["workspace-coordinator"],
      config,
      settings,
    },
    [pane],
    [frontend],
  );
  const [slot] = slots;
  assert.equal(slot.state, "live");
  assert.equal(slot.pane, "%8");
  assert.equal(slot.marker, marker(published.revision, "ops", "codex", id));
  assert.equal(JSON.parse(JSON.stringify(slot)).role, "workspace-coordinator");
  const calls = [];
  markPane(slot, undefined, (args) => calls.push(args));
  assert.deepEqual(calls[0], [
    "set-option",
    "-p",
    "-t",
    "%8",
    "@game-session-role",
    "ops",
  ]);
});

test("rejects ambiguous app membership and duplicate launch targets", () => {
  const ambiguous = {
    apps: {
      ...config.apps,
      another: { name: "Another", path: "elsewhere", roles: ["maintainer"] },
    },
  };
  assert.throws(
    () => plan(root, registry, { roles, config: ambiguous }, [], []),
    /launch root is ambiguous across apps another, first/,
  );
  assert.throws(
    () =>
      plan(
        root,
        registry,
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
  const nativeId = registry.roles.maintainer.conversations.codex;
  const other = {
    pane: "%1",
    role: "maintainer",
    harness: "codex",
    id: registry.roles.ops.conversations.codex,
    session: "codex-other",
    name: "app_first_maintainer",
    dead: false,
    frontends: [],
  };
  assert.equal(plan(root, registry, options, [other], [])[0].state, "missing");
  const owner = {
    harness: "codex",
    id: nativeId,
    cwd: "/fixture/project-a",
    remoteRequested: true,
  };
  assert.match(
    plan(root, registry, options, [other], [owner])[0].reason,
    /outside a verified live pane/,
  );
  const pane = { ...other, id: nativeId, frontends: [owner] };
  assert.equal(plan(root, registry, options, [pane], [owner])[0].state, "live");
  assert.match(
    plan(root, registry, options, [pane], [owner, owner])[0].reason,
    /Multiple candidate panes or frontend processes/,
  );
  assert.equal(
    plan(root, registry, options, [{ ...pane, role: "ops" }], [owner])[0].state,
    "blocked",
  );
});

test("uses normal harness permission modes and explicit Claude features", () => {
  const slot = {
    role: "maintainer",
    name: "maintainer-window",
    id: registry.roles.maintainer.conversations.codex,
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
  const bindings = structuredClone(registry);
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
