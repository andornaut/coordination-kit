import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appForRole,
  launchArgs,
  plan,
  resolveSessionRole,
  windowName,
} from "../scripts/session-plan.mjs";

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
    slots.map(({ role, appId, cwd, session, name }) => ({
      role,
      appId,
      cwd,
      session,
      name,
    })),
    [
      {
        role: "maintainer",
        appId: "first",
        cwd: "/fixture/project-a",
        session: "codex-team",
        name: "app_first_maintainer",
      },
      {
        role: "ops",
        appId: null,
        cwd: "/fixture",
        session: "codex-team",
        name: "role_ops",
      },
      {
        role: "other/editor",
        appId: "second",
        cwd: "/fixture/project-b",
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
