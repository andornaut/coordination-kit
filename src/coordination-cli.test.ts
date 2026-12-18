import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { test } from "vitest";

import {
  ckJson,
  coordinationCheck,
  failingRoles,
  normaliseQuestionList,
  normaliseRoleList,
  pendingQuestionRoles,
  readRoleList,
  roleCheck,
  wakeControl,
  workspaceLayout,
} from "./coordination-cli.ts";
import { coordinationKit, roleEntry } from "./testing/coordination-kit.ts";
import type { Env } from "./types.ts";

const id = "12345678-1234-1234-1234-123456789abc";
const output = (fields = {}) => ({
  revision: 7,
  root: "/games",
  stateDir: "/games/.coordination-kit",
  codexControlSocket: "/run/codex.sock",
  apps: [
    {
      app: "ada",
      name: "Ada the Navigator",
      path: "/ada",
      short: "ada",
      brief: "/ada/docs/roles/ada.md",
    },
    {
      app: "games-workspace",
      name: "games-workspace",
      path: "/games",
      short: "games-workspace",
      brief: null,
    },
  ],
  roles: [
    roleEntry("games-workspace", {
      conversations: { claude: id },
      worktree: "/games/.worktrees/default",
      cwd: "/games/.worktrees/default",
    }),
    roleEntry("ada/tech", {
      app: "ada",
      role: "tech",
      conversations: { codex: id },
      worktree: "/ada/.worktrees/tech",
      cwd: "/ada/.worktrees/tech",
      brief: "/ada/docs/roles/tech.md",
    }),
  ],
  ...fields,
});

test("role list output is keyed by address and supplies the layout", () => {
  const list = normaliseRoleList(output());
  assert.equal(list.revision, 7);
  assert.deepEqual(Object.keys(list.roles), ["games-workspace", "ada/tech"]);
  assert.deepEqual(list.roles["games-workspace"]?.conversations, {
    claude: id,
    codex: null,
  });
  assert.equal(list.roles["games-workspace"]?.app, "games-workspace");
  assert.equal(list.codexControlSocket, "/run/codex.sock");
  assert.equal(normaliseRoleList(output({ codexControlSocket: null })).codexControlSocket, null);
  assert.deepEqual(workspaceLayout(list), {
    root: "/games",
    stateDir: "/games/.workspace-kit",
    handoffsDir: "/games/.coordination-kit/handoffs",
  });
  assert.deepEqual(list.apps, {
    ada: { app: "ada", path: "/ada", short: "ada", brief: "/ada/docs/roles/ada.md" },
    "games-workspace": {
      app: "games-workspace",
      path: "/games",
      short: "games-workspace",
      brief: null,
    },
  });
  assert.equal(list.roles["ada/tech"]?.short, "ada");
  assert.equal(list.roles["games-workspace"]?.roleBrief, null);
  assert.equal(list.roles["ada/tech"]?.roleBrief, "/ada/docs/roles/tech.md");
});

test("real Coordination Kit 20.3.2 role list output is accepted with app and role briefs", () => {
  // Captured from a throwaway root with briefRoot "docs/roles" holding the app briefs ada.md and
  // workspace.md and the role briefs art.md and tech.md, with the root path replaced by /workspace.
  // kit and workspace declare no roles.
  const captured = JSON.parse(
    readFileSync(new URL("testing/coordination-kit-20.3.2.json", import.meta.url), "utf8"),
  ) as { "role-list": unknown };
  const list = normaliseRoleList(captured["role-list"]);
  assert.deepEqual(
    Object.values(list.apps).map(({ app, brief }) => [app, brief]),
    [
      ["ada", "/workspace/docs/roles/ada.md"],
      ["kit", null],
      ["workspace", "/workspace/docs/roles/workspace.md"],
    ],
  );
  assert.deepEqual(
    Object.values(list.roles).map(({ address, roleBrief }) => [address, roleBrief]),
    [
      ["ada/art", "/workspace/docs/roles/art.md"],
      ["ada/tech", "/workspace/docs/roles/tech.md"],
      ["kit", null],
      ["workspace", null],
    ],
  );
});

test("role list output that breaks the contract is refused", () => {
  const [kit] = output().roles;
  const roles = (...entries: unknown[]) => output({ roles: entries });
  for (const [raw, detail] of [
    [output({ revision: -1 }), /revision/],
    [output({ root: "games" }), /root/],
    [output({ stateDir: undefined }), /stateDir/],
    [output({ codexControlSocket: undefined }), /codexControlSocket/],
    [output({ roles: {} }), /roles/],
    [output({ apps: [{ app: "ada", path: "ada", short: "ada" }] }), /app ada/],
    [output({ apps: [{ app: "ada", path: "/ada" }] }), /app ada/],
    [output({ apps: [{ app: "ada", path: "/ada", short: "Ada" }] }), /app ada/],
    [output({ apps: [{ app: "ada", path: "/ada", short: "ada" }] }), /app ada: invalid brief/],
    [
      output({ apps: [{ app: "ada", path: "/ada", short: "ada", brief: "docs/roles/ada.md" }] }),
      /app ada: invalid brief/,
    ],
    [
      output({
        apps: [
          { app: "ada", path: "/ada", short: "games", brief: null },
          { app: "games-workspace", path: "/games", short: "games", brief: null },
        ],
      }),
      /app games-workspace/,
    ],
    [roles({ ...kit, short: "kit" }), /games-workspace/],
    [roles({ ...kit, app: "unlisted", short: "unlisted" }), /games-workspace/],
    [roles(kit, kit), /duplicate games-workspace/],
    [roles({ ...kit, app: null }), /games-workspace/],
    [roles({ ...kit, harness: "other" }), /games-workspace/],
    [roles({ ...kit, conversations: { claude: id } }), /games-workspace/],
    [roles({ ...kit, cwd: "." }), /games-workspace/],
    [roles({ ...kit, worktree: "edits" }), /games-workspace/],
    [roles({ ...kit, brief: "docs/roles/games-workspace.md" }), /games-workspace: invalid brief/],
    [roles({ ...kit, brief: undefined }), /games-workspace: invalid brief/],
  ] as [unknown, RegExp][]) {
    assert.throws(
      () => normaliseRoleList(raw),
      (error: Error) =>
        /Unexpected coordination-kit role list output/.test(error.message) &&
        detail.test(error.message),
    );
  }
});

test("the CLI port runs as the workspace operator and reports failures", () => {
  const seen: unknown[] = [];
  const ports = {
    env: { PATH: "/bin", CLAUDE_CODE_SESSION_ID: "a", CODEX_THREAD_ID: "b" },
    ck: (root: string, args: string[], env?: Env) => {
      seen.push({ root, args, env });
      return { status: 0, stdout: JSON.stringify(output()) };
    },
  };
  assert.equal(readRoleList(ports, "/games").revision, 7);
  assert.deepEqual(seen, [{ root: "/games", args: ["role", "list"], env: { PATH: "/bin" } }]);
  assert.throws(() => readRoleList(ports, "/elsewhere"), /reported root \/games for \/elsewhere/);
  assert.throws(
    () =>
      ckJson({ ck: () => ({ status: 1, stderr: "coordination-kit: busy\n" }) }, "/", [
        "role",
        "list",
      ]),
    /coordination-kit role list failed: coordination-kit: busy$/,
  );
  assert.throws(
    () => ckJson({ ck: () => ({ status: 0, stdout: "text" }) }, "/", ["role", "list"]),
    /printed invalid JSON/,
  );
});

test("pending question roles come from the question list", () => {
  const question = (role: string, state: string) => ({
    id: `q-${role}`,
    role,
    state,
    title: "t",
  });
  const ck = coordinationKit({
    questions: [question("ada/tech", "pending"), question("kit", "answered")],
  });
  assert.deepEqual([...pendingQuestionRoles({ ck }, "/")], ["ada/tech"]);
  assert.deepEqual(ck.calls[0]?.args, ["question", "list", "--state", "pending"]);
  assert.deepEqual(normaliseQuestionList({ schema: 1, questions: [] }), []);
  for (const raw of [
    { questions: [] },
    { schema: 1, questions: [{ id: "q", state: "pending" }] },
  ]) {
    assert.throws(
      () => normaliseQuestionList(raw),
      /Unexpected coordination-kit question list output/,
    );
  }
});

test("wake control requires Coordination Kit to confirm each transition", () => {
  const ck = coordinationKit({ paused: false });
  const wake = wakeControl({ ck }, "/");
  assert.equal(wake.paused(), false);
  wake.set(true);
  assert.equal(wake.paused(), true);
  wake.set(false);
  assert.deepEqual(
    ck.calls.map(({ args }) => args.join(" ")),
    ["wake status", "wake pause", "wake status", "wake resume"],
  );
  const stuck = wakeControl({ ck: () => ({ status: 0, stdout: '{"paused":true}' }) }, "/");
  assert.throws(() => stuck.set(false), /was not confirmed/);
});

test("role check passes or fails by exit status and refuses other exits", () => {
  const reply = (status: number, stdout: string, stderr = "") => ({
    ck: (_root: string, args: string[]) => {
      assert.deepEqual(args, ["role", "check", "ada/tech"]);
      return { status, stdout, stderr };
    },
  });
  const checked = (ok: boolean, problem: string | null) =>
    JSON.stringify({
      ok,
      revision: 3,
      roles: [
        {
          address: "ada/tech",
          harness: "claude",
          conversation: id,
          bound: true,
          exists: ok,
          socket: null,
          ok,
          problem,
        },
      ],
    });
  const passed = roleCheck(reply(0, checked(true, null)), "/", ["ada/tech"]);
  assert.equal(passed.passed, true);
  assert.deepEqual(failingRoles(passed.report), []);
  const failed = roleCheck(reply(1, checked(false, "conversation-missing")), "/", ["ada/tech"]);
  assert.equal(failed.passed, false);
  assert.deepEqual(failingRoles(failed.report), ["ada/tech (conversation-missing)"]);
  assert.throws(
    () => roleCheck(reply(1, checked(true, null)), "/", ["ada/tech"]),
    /Unexpected coordination-kit role check output/,
  );
  assert.throws(
    () => roleCheck(reply(0, '{"roles":[]}'), "/", ["ada/tech"]),
    /Unexpected coordination-kit role check output/,
  );
  assert.throws(
    () => roleCheck(reply(2, "", "usage\n"), "/", ["ada/tech"]),
    /coordination-kit role check failed: usage$/,
  );
  assert.throws(
    () => roleCheck(reply(1, "not json"), "/", ["ada/tech"]),
    /role check printed invalid JSON/,
  );
});

test("coordination check returns its report on exit 0 or 1 and an error otherwise", () => {
  const reply = (status: number, stdout: string, stderr = "") => ({
    ck: (_root: string, args: string[]) => {
      assert.deepEqual(args, ["check"]);
      return { status, stdout, stderr };
    },
  });
  const report = (ok: boolean) => JSON.stringify({ schema: 1, ok, apps: [] });
  assert.deepEqual(coordinationCheck(reply(0, report(true)), "/"), {
    schema: 1,
    ok: true,
    apps: [],
  });
  assert.deepEqual(coordinationCheck(reply(1, report(false)), "/"), {
    schema: 1,
    ok: false,
    apps: [],
  });
  assert.deepEqual(coordinationCheck(reply(1, report(true)), "/"), {
    error: "unexpected coordination-kit check output (exit 1)",
  });
  assert.deepEqual(coordinationCheck(reply(0, "not json"), "/"), {
    error: "unexpected coordination-kit check output (exit 0)",
  });
  assert.deepEqual(coordinationCheck(reply(3, "", '{"error":"config-missing"}'), "/"), {
    error: '{"error":"config-missing"}',
  });
});
