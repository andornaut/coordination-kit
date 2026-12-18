import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { test } from "vitest";

import {
  ckJson,
  coordinationCheck,
  countCoordination,
  failingRoles,
  normaliseCoordinationStatus,
  normaliseHandoff,
  normaliseQuestionList,
  normaliseRoleList,
  pendingQuestionRoles,
  readCoordinationStore,
  readHandoff,
  readRoleList,
  roleCheck,
  staleChannelProblems,
  wakeControl,
  workspaceLayout,
} from "./coordination-cli.ts";
import type { Refusal } from "./refusal.ts";
import { coordinationKit, roleEntry } from "./testing/coordination-kit.ts";
import type { Env, ProcessResult } from "./types.ts";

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
      cwd: "/games",
    }),
    roleEntry("ada/tech", {
      app: "ada",
      role: "tech",
      conversations: { codex: id },
      cwd: "/ada",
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
  });
  assert.deepEqual(list.apps, {
    ada: { app: "ada", short: "ada", instructions: "/ada/docs/roles/ada.md" },
    "games-workspace": { app: "games-workspace", short: "games-workspace", instructions: null },
  });
  assert.equal(list.roles["ada/tech"]?.cwd, "/ada");
  assert.equal(list.roles["ada/tech"]?.short, "ada");
  assert.equal(list.roles["games-workspace"]?.roleInstructions, null);
  assert.equal(list.roles["ada/tech"]?.roleInstructions, "/ada/docs/roles/tech.md");
});

// Real Coordination Kit 20.4.0 output from a throwaway root at /workspace with briefRoot
// "docs/roles" holding the app instructions ada.md and workspace.md and the role instructions
// art.md and tech.md. ada and workspace share the root's checkout; kit is its own checkout. kit
// and workspace declare no roles. ada/tech opened a pending question and set a hold on ada/art,
// the operator set an app hold on kit and sent ada/tech and workspace a message. workspace's wake
// channel recorded the installed CLI, which then changed, so its wake was refused as stale. The
// store failures come from an unreadable store and a corrupt journal batch.
const captured = JSON.parse(
  readFileSync(new URL("testing/coordination-kit-20.4.0.json", import.meta.url), "utf8"),
) as Record<string, { status: number; stdout: string; stderr: string }>;
const capturedJson = (name: string): unknown => JSON.parse(captured[name]!.stdout);

test("real Coordination Kit 20.4.0 role list output is accepted with instructions", () => {
  const list = normaliseRoleList(capturedJson("role-list"));
  assert.deepEqual(
    Object.values(list.apps).map(({ app, instructions }) => [app, instructions]),
    [
      ["ada", "/workspace/docs/roles/ada.md"],
      ["kit", null],
      ["workspace", "/workspace/docs/roles/workspace.md"],
    ],
  );
  assert.deepEqual(
    Object.values(list.roles).map(({ address, cwd, roleInstructions }) => [
      address,
      cwd,
      roleInstructions,
    ]),
    [
      ["ada/art", "/workspace/ada", "/workspace/docs/roles/art.md"],
      ["ada/tech", "/workspace/ada", "/workspace/docs/roles/tech.md"],
      ["kit", "/workspace/kit", null],
      ["workspace", "/workspace", null],
    ],
  );
});

test("real Coordination Kit 20.4.0 status output gives role counts and stale channels", () => {
  const list = normaliseRoleList(capturedJson("role-list"));
  const store = normaliseCoordinationStatus(capturedJson("status"));
  assert.deepEqual(store, {
    status: "available",
    pendingQuestions: [{ id: "q-ada-tech-1", role: "ada/tech" }],
    activeHolds: [
      { id: "h-ada-tech-1", role: "ada/tech", scope: "role:ada/art" },
      { id: "h-coordination-kit-operator-1", role: "coordination-kit/operator", scope: "app:kit" },
    ],
    unread: [
      { id: "c1686c42-3eb0-44f6-a4de-a0edbab0ab5e", to: "ada/tech" },
      { id: "b4c1424b-9e6e-4613-b8de-349045968326", to: "workspace" },
    ],
    staleChannels: [
      {
        role: "workspace",
        wake: "9c345d1b-476a-4d5b-a7aa-c9b6a692b58c",
        at: "2026-12-18T03:06:37.097Z",
      },
    ],
  });
  assert.deepEqual(countCoordination(list, Object.keys(list.roles), store), {
    status: "available",
    roles: {
      "ada/art": { pendingQuestions: 0, activeHolds: 1, unread: 0 },
      "ada/tech": { pendingQuestions: 1, activeHolds: 0, unread: 1 },
      kit: { pendingQuestions: 0, activeHolds: 1, unread: 0 },
      workspace: { pendingQuestions: 0, activeHolds: 0, unread: 1 },
    },
  });
  // A hold with scope "role" holds its owner.
  const own = { ...store, activeHolds: [{ id: "h", role: "kit", scope: "role" }] };
  assert.equal(countCoordination(list, ["kit"], own).roles.kit?.activeHolds, 1);
  // Only the selected roles' stale channels are problems.
  assert.deepEqual(staleChannelProblems(store, Object.keys(list.roles)), [
    {
      code: "wake-channel-stale",
      message:
        "workspace: wake channel runs a Coordination Kit that is no longer installed; " +
        "reconnect /mcp or restart the session",
      subject: "workspace",
    },
  ]);
  assert.deepEqual(staleChannelProblems(store, ["ada/tech"]), []);
});

test("an unavailable or unexpected Coordination Kit status leaves the store unknown", () => {
  const roleList = normaliseRoleList(output());
  const roles = ["ada/tech"];
  const unknown = { "ada/tech": { pendingQuestions: null, activeHolds: null, unread: null } };
  const status = (store: unknown, fields: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 3,
      root: "/games",
      filters: { address: null },
      store,
      pendingQuestions: [],
      activeHolds: [],
      unread: [],
      staleChannels: [],
      ...fields,
    });
  const calls: string[][] = [];
  const read = (reply: { status: number; stdout?: string; stderr?: string }) =>
    countCoordination(
      roleList,
      roles,
      readCoordinationStore(
        {
          ck: (_root, args) => {
            calls.push(args);
            return reply;
          },
          env: {},
        },
        "/games",
      ),
    );
  assert.deepEqual(read({ status: 0, stdout: status({ status: "absent" }) }), {
    status: "absent",
    roles: { "ada/tech": { pendingQuestions: 0, activeHolds: 0, unread: 0 } },
  });
  assert.deepEqual(calls[0], ["status", "--format", "json"]);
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
    [
      { status: 0, stdout: status({ status: "available" }, { root: "games" }) },
      "Unexpected coordination-kit status output: root",
    ],
    [
      { status: 0, stdout: status({ status: "available" }, { filters: { address: 1 } }) },
      "Unexpected coordination-kit status output: filters",
    ],
    [
      { status: 0, stdout: status({ status: "available" }, { staleChannels: undefined }) },
      "Unexpected coordination-kit status output: staleChannels",
    ],
    [
      {
        status: 0,
        stdout: status({ status: "available" }, { staleChannels: [{ role: "ada/tech" }] }),
      },
      "Unexpected coordination-kit status output: staleChannels",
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
    [output({ apps: [{ app: "ada", path: "/ada", branch: "main" }] }), /app ada/],
    [output({ apps: [{ app: "ada", path: "/ada", branch: "main", short: "Ada" }] }), /app ada/],
    [
      output({ apps: [{ app: "ada", path: "/ada", branch: "main", short: "ada" }] }),
      /app ada: invalid instructions path/,
    ],
    [
      output({
        apps: [{ app: "ada", path: "/ada", branch: "main", short: "ada", brief: "docs/ada.md" }],
      }),
      /app ada: invalid instructions path/,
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
    [roles({ ...kit, cwd: undefined }), /games-workspace/],
    [
      roles({ ...kit, brief: "docs/roles/games-workspace.md" }),
      /games-workspace: invalid instructions path/,
    ],
    [roles({ ...kit, brief: undefined }), /games-workspace: invalid instructions path/],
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

// Real Coordination Kit 20.5.0 `handoff show ID` output from a throwaway root at /workspace whose
// app ada has the roles art and tech on Codex and whose app kit has one role. h-1 moves ada to
// Claude: preparing, then sent once both roles were ready. h-2 moved kit to Claude and completed,
// and h-3 moving kit back to Codex was cancelled. h-9 does not exist.
const handoffs = JSON.parse(
  readFileSync(new URL("testing/coordination-kit-20.5.0.json", import.meta.url), "utf8"),
) as Record<string, ProcessResult>;

test("handoff show yields an open handoff's target harness and roles, and refuses others", () => {
  const ids: Record<string, string> = {
    "handoff-show-completed": "h-2",
    "handoff-show-cancelled": "h-3",
    "handoff-show-missing": "h-9",
  };
  const show = (name: string) =>
    readHandoff({ ck: () => handoffs[name]! }, "/workspace", ids[name] ?? "h-1");
  for (const state of ["preparing", "sent"]) {
    assert.deepEqual(show(`handoff-show-${state}`), {
      id: "h-1",
      state,
      to: "claude",
      roles: ["ada/art", "ada/tech"],
    });
  }
  for (const [name, handoff, state] of [
    ["handoff-show-completed", "h-2", "completed"],
    ["handoff-show-cancelled", "h-3", "cancelled"],
  ]) {
    assert.throws(
      () => show(name!),
      (error: Refusal) =>
        error.code === "handoff-closed" &&
        error.detail.handoff === handoff &&
        error.detail.state === state,
    );
  }
  assert.throws(
    () => show("handoff-show-missing"),
    (error: Refusal) => error.code === "handoff-missing" && error.detail.handoff === "h-9",
  );
  // Another handoff's record, or unexpected output, is not read as the requested one.
  assert.throws(
    () => normaliseHandoff(JSON.parse(handoffs["handoff-show-sent"]!.stdout!), "h-2"),
    /Unexpected coordination-kit handoff show output/,
  );
  assert.throws(
    () =>
      readHandoff({ ck: () => ({ status: 2, stderr: "coordination-kit: usage\n" }) }, "/", "h-1"),
    /coordination-kit handoff show failed: coordination-kit: usage/,
  );
});
