import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { test } from "vitest";

import {
  ckJson,
  coordinationCheck,
  coordinationStatus,
  countCoordination,
  failingRoles,
  normaliseCoordinationStatus,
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
  remote: "origin",
  apps: [
    {
      app: "ada",
      name: "Ada the Navigator",
      path: "/ada",
      branch: "trunk",
      short: "ada",
      brief: "/ada/docs/roles/ada.md",
    },
    {
      app: "games-workspace",
      name: "games-workspace",
      path: "/games",
      branch: "main",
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
    ada: {
      app: "ada",
      path: "/ada",
      branch: "trunk",
      short: "ada",
      brief: "/ada/docs/roles/ada.md",
    },
    "games-workspace": {
      app: "games-workspace",
      path: "/games",
      branch: "main",
      short: "games-workspace",
      brief: null,
    },
  });
  assert.equal(list.roles["ada/tech"]?.short, "ada");
  assert.equal(list.roles["games-workspace"]?.roleBrief, null);
  assert.equal(list.roles["ada/tech"]?.roleBrief, "/ada/docs/roles/tech.md");
});

// Real Coordination Kit 20.3.3 output from a throwaway root at /workspace with briefRoot
// "docs/roles" holding the app briefs ada.md and workspace.md and the role briefs art.md and
// tech.md. ada and workspace share the root's checkout on main, which has no remote; kit is its own
// checkout whose origin HEAD names trunk. kit and workspace declare no roles. ada/tech opened a
// pending question and set a hold on ada/art, the operator set an app hold on kit and sent ada/tech
// a message. The store failures come from an unreadable store and a corrupt journal batch.
const captured = JSON.parse(
  readFileSync(new URL("testing/coordination-kit-20.3.3.json", import.meta.url), "utf8"),
) as Record<string, { status: number; stdout: string; stderr: string }>;
const capturedJson = (name: string): unknown => JSON.parse(captured[name]!.stdout);

test("real Coordination Kit 20.3.3 role list output is accepted with branches and briefs", () => {
  const list = normaliseRoleList(capturedJson("role-list"));
  assert.deepEqual(
    Object.values(list.apps).map(({ app, branch, brief }) => [app, branch, brief]),
    [
      ["ada", "main", "/workspace/docs/roles/ada.md"],
      ["kit", "trunk", null],
      ["workspace", "main", "/workspace/docs/roles/workspace.md"],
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

test("real Coordination Kit 20.3.3 store-only status output is counted per role", () => {
  const list = normaliseRoleList(capturedJson("role-list"));
  const store = normaliseCoordinationStatus(capturedJson("status"));
  assert.deepEqual(store, {
    status: "available",
    pendingQuestions: [{ id: "q-ada-tech-1", role: "ada/tech" }],
    activeHolds: [
      { id: "h-ada-tech-1", role: "ada/tech", scope: "role:ada/art" },
      { id: "h-coordination-kit-operator-1", role: "coordination-kit/operator", scope: "app:kit" },
    ],
    unread: [{ id: "c15fc005-a53f-419e-84b7-82c33d772550", to: "ada/tech" }],
  });
  assert.deepEqual(countCoordination(list, Object.keys(list.roles), store), {
    status: "available",
    roles: {
      "ada/art": { pendingQuestions: 0, activeHolds: 1, unread: 0 },
      "ada/tech": { pendingQuestions: 1, activeHolds: 0, unread: 1 },
      kit: { pendingQuestions: 0, activeHolds: 1, unread: 0 },
      workspace: { pendingQuestions: 0, activeHolds: 0, unread: 0 },
    },
  });
  // A hold with scope "role" holds its owner.
  const own = { ...store, activeHolds: [{ id: "h", role: "kit", scope: "role" }] };
  assert.equal(countCoordination(list, ["kit"], own).roles.kit?.activeHolds, 1);
});

test("an unavailable or unexpected Coordination Kit status leaves the counts unknown", () => {
  const roleList = normaliseRoleList(output());
  const roles = ["ada/tech"];
  const unknown = { "ada/tech": { pendingQuestions: null, activeHolds: null, unread: null } };
  const status = (store: unknown, fields: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 3,
      storeOnly: true,
      store,
      pendingQuestions: [],
      activeHolds: [],
      unread: [],
      ...fields,
    });
  const calls: string[][] = [];
  const read = (reply: { status: number; stdout?: string; stderr?: string }) =>
    coordinationStatus(
      {
        ck: (_root, args) => {
          calls.push(args);
          return reply;
        },
        env: {},
      },
      "/games",
      roleList,
      roles,
    );
  assert.deepEqual(read({ status: 0, stdout: status({ status: "absent" }) }), {
    status: "absent",
    roles: { "ada/tech": { pendingQuestions: 0, activeHolds: 0, unread: 0 } },
  });
  assert.deepEqual(calls[0], ["status", "--format", "json", "--store-only"]);
  for (const [reply, reason] of [
    // The store reports its failure, also when a retry cannot help (exit 3).
    [captured["status-store-unreadable"]!, "store unavailable: store-unreadable"],
    [captured["status-journal-corrupt"]!, "store unavailable: journal-corrupt"],
    [
      { status: 3, stdout: "", stderr: '{"error":"external-state-root"}\n' },
      '{"error":"external-state-root"}',
    ],
    [
      { status: 1, stdout: "", stderr: "coordination-kit: journal-busy\n" },
      "coordination-kit: journal-busy",
    ],
    [{ status: 2, stdout: "", stderr: "" }, "exit 2"],
    [{ status: 0, stdout: "{" }, "printed invalid JSON"],
    [
      { status: 0, stdout: status({ status: "available" }, { schema: 2 }) },
      "Unexpected coordination-kit status output: schema",
    ],
    [
      { status: 0, stdout: status({ status: "available" }, { storeOnly: undefined }) },
      "Unexpected coordination-kit status output: schema",
    ],
    [
      { status: 0, stdout: status({ status: "fine" }) },
      "Unexpected coordination-kit status output: store",
    ],
    [
      { status: 0, stdout: status({ status: "available" }, { unread: [{ id: "m" }] }) },
      "Unexpected coordination-kit status output: unread",
    ],
    [
      {
        status: 0,
        stdout: status(
          { status: "available" },
          { pendingQuestions: [{ id: "q", role: "ada/tech", state: "answered" }] },
        ),
      },
      "Unexpected coordination-kit status output: pendingQuestions",
    ],
    [
      {
        status: 0,
        stdout: status({ status: "available" }, { activeHolds: [{ id: "h", role: null }] }),
      },
      "Unexpected coordination-kit status output: activeHolds",
    ],
  ] as const) {
    assert.deepEqual(read(reply), { status: "unavailable", reason, roles: unknown }, reason);
  }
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
    [output({ apps: [{ app: "ada", path: "ada", branch: "main", short: "ada" }] }), /app ada/],
    [output({ apps: [{ app: "ada", path: "/ada", branch: "main" }] }), /app ada/],
    [output({ apps: [{ app: "ada", path: "/ada", branch: "main", short: "Ada" }] }), /app ada/],
    ...[undefined, "", "-main", "a..b", "a b", "@"].map((branch) => [
      output({ apps: [{ app: "ada", path: "/ada", branch, short: "ada", brief: null }] }),
      /app ada/,
    ]),
    [
      output({ apps: [{ app: "ada", path: "/ada", branch: "main", short: "ada" }] }),
      /app ada: invalid brief/,
    ],
    [
      output({
        apps: [{ app: "ada", path: "/ada", branch: "main", short: "ada", brief: "docs/ada.md" }],
      }),
      /app ada: invalid brief/,
    ],
    [
      output({
        apps: [
          { app: "ada", path: "/ada", branch: "main", short: "games", brief: null },
          { app: "games-workspace", path: "/games", branch: "main", short: "games", brief: null },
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
