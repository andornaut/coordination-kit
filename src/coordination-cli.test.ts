import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { test } from "vitest";

import {
  ckJson,
  coordinationCheck,
  countCoordination,
  exactFreshTargetBinding,
  normaliseCoordinationStatus,
  normaliseHandoff,
  normaliseQuestionList,
  normaliseRoleList,
  pendingQuestionRoles,
  readCoordinationStore,
  readHandoff,
  readRoleList,
  roleCheck,
  roleCheckBlock,
  staleChannelProblems,
  wakeControl,
  workspaceLayout,
} from "./coordination-cli.ts";
import type { Refusal } from "./refusal.ts";
import { coordinationKit, type FixtureRole, roleEntry } from "./testing/coordination-kit.ts";
import type { Env, ProcessResult } from "./types.ts";

const id = "12345678-1234-1234-1234-123456789abc";
const output = (fields = {}) => ({
  schema: 1,
  revision: 7,
  root: "/games",
  stateDir: "/games/.coordination-kit",
  codexControlSocket: "/run/codex.sock",
  apps: [
    {
      app: "ada",
      name: "Ada the Navigator",
      path: "/ada",
      branch: "trunk",
      short: "ada",
      instructions: "/ada/docs/roles/ada.md",
    },
    {
      app: "games-workspace",
      name: "games-workspace",
      path: "/games",
      branch: "main",
      short: "games-workspace",
      instructions: null,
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
      instructions: "/ada/docs/roles/tech.md",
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
    mistral: null,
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

// Real Coordination Kit 23.3.0 output from a throwaway root at /workspace whose default
// instructions root docs/roles holds the app instructions ada.md and workspace.md and the role
// instructions art.md and tech.md. ada and workspace share the root's checkout; kit is its own
// checkout on trunk. kit and workspace declare no roles. ada/art, ada/tech and workspace joined on
// Claude and kit on Codex, with no transcript or Codex socket, so role check fails each. ada/art
// was then cleared: a transcript header naming its conversation with via "clear" let role join
// rebind it, so its clearedFrom names the old conversation, and the transcript was removed.
// ada/tech opened a pending question and set a hold on ada/art, the operator set an app hold on
// kit and sent ada/tech and workspace a message. The installed CLI changed after workspace's wake
// server started, so its wake was refused as stale. check-problems ran with art.md removed. The
// store failures come from an unreadable journal and a corrupt journal batch. Handoff ho-1 moves
// ada to Codex: preparing, then sent once both roles were ready. ho-2 moved kit to Claude and
// completed, and ho-3 moving kit back to Codex was cancelled. ho-9 does not exist.
const captured = JSON.parse(
  readFileSync(new URL("testing/coordination-kit-23.3.0.json", import.meta.url), "utf8"),
) as Record<string, ProcessResult & { stdout: string }>;
const capturedJson = (name: string): unknown => JSON.parse(captured[name]!.stdout);

// Adapt historical test data only, retaining its instructions, cleared IDs and other facts.
// The runtime reader requires the current three-harness contract.
function currentRoleListFixture(raw: unknown): unknown {
  const list = raw as { roles: FixtureRole[] };
  return {
    ...list,
    roles: list.roles.map((role) => ({
      ...role,
      conversations: { ...role.conversations, mistral: null },
      mistralSession: null,
      claudeLaunchCwd: role.cwd,
    })),
  };
}

test("role list retains captured instructions and cleared IDs with current Mistral fields", () => {
  const list = normaliseRoleList(currentRoleListFixture(capturedJson("role-list")));
  assert.deepEqual(
    Object.values(list.apps).map(({ app, instructions }) => [app, instructions]),
    [
      ["ada", "/workspace/docs/roles/ada.md"],
      ["kit", null],
      ["workspace", "/workspace/docs/roles/workspace.md"],
    ],
  );
  assert.deepEqual(
    Object.values(list.roles).map(({ address, clearedFrom, cwd, roleInstructions }) => [
      address,
      cwd,
      roleInstructions,
      clearedFrom,
    ]),
    [
      [
        "ada/art",
        "/workspace/ada",
        "/workspace/docs/roles/art.md",
        ["33333333-4444-4555-8666-777777777777"],
      ],
      ["ada/tech", "/workspace/ada", "/workspace/docs/roles/tech.md", []],
      ["kit", "/workspace/kit", null, []],
      ["workspace", "/workspace", null, []],
    ],
  );
});

test("real Coordination Kit 23.3.0 status output gives role counts, stale channels and the wake pause", () => {
  const list = normaliseRoleList(currentRoleListFixture(capturedJson("role-list")));
  const store = normaliseCoordinationStatus(capturedJson("status"));
  assert.deepEqual(store, {
    status: "available",
    pendingQuestions: [{ id: "q-ada-tech-1", role: "ada/tech" }],
    activeHolds: [
      { id: "h-ada-tech-1", role: "ada/tech", scope: "role:ada/art" },
      { id: "h-coordination-kit-operator-1", role: "coordination-kit/operator", scope: "app:kit" },
    ],
    unread: [
      { id: "3a5fc8b0-0f81-494a-bf9a-77d24d70e073", to: "ada/tech" },
      { id: "64db48d1-7f25-435e-af71-fa9496f06c16", to: "workspace" },
    ],
    staleChannels: [
      {
        role: "workspace",
        wake: "3e1bfb01-c077-4cb4-8462-0fec5ebb4b38",
        at: "2026-12-20T00:44:53.349Z",
      },
    ],
    paused: false,
  });
  assert.equal(normaliseCoordinationStatus(capturedJson("status-paused")).paused, true);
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
      complete: true,
      wakes: { paused: false },
      ...fields,
    });
  const calls: string[][] = [];
  const read = (reply: ProcessResult) =>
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
    // The store reports its failure in a printed report; any other exit prints none.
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
    [
      { status: 0, stdout: status({ status: "available" }, { complete: undefined }) },
      "Unexpected coordination-kit status output: complete",
    ],
    [
      { status: 0, stdout: status({ status: "available" }, { wakes: {} }) },
      "Unexpected coordination-kit status output: wakes",
    ],
  ] as const) {
    assert.deepEqual(read(reply), { status: "unavailable", reason, roles: unknown }, reason);
  }
  // A printed report gives the wake pause even when the store is unavailable; no report gives none.
  const store = (reply: ProcessResult) => readCoordinationStore({ ck: () => reply }, "/workspace");
  assert.equal(store(captured["status-journal-corrupt"]!).paused, false);
  assert.equal(store({ status: 1, stderr: "coordination-kit: journal-busy\n" }).paused, null);
});

test("a Claude launch directory is the checkout or a single-role app's root", () => {
  const [kit, tech] = output().roles as FixtureRole[];
  const read = (...roles: unknown[]) => normaliseRoleList(output({ roles })).roles;
  const launch = (...roles: unknown[]) => Object.values(read(...roles)).at(-1)!.claudeLaunchCwd;
  assert.equal(launch({ ...tech, claudeLaunchCwd: "/ada" }), "/ada");
  assert.equal(launch({ ...tech, claudeLaunchCwd: "/games" }), "/games");
  for (const claudeLaunchCwd of ["/other", "", ".", null, 1, undefined]) {
    assert.throws(() => read(kit, { ...tech, claudeLaunchCwd }), /ada\/tech/);
  }
  assert.throws(
    () =>
      read({ ...tech, claudeLaunchCwd: "/games" }, { ...tech, address: "ada/art", role: "art" }),
    /ada\/tech: shared Claude directory requires a single-role app/,
  );
});

test("role list output that breaks the contract is refused", () => {
  const [kit] = output().roles;
  const roles = (...entries: unknown[]) => output({ roles: entries });
  for (const [raw, detail] of [
    [output({ schema: 2 }), /schema/],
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
        apps: [
          { app: "ada", path: "/ada", branch: "main", short: "ada", instructions: "docs/ada.md" },
        ],
      }),
      /app ada: invalid instructions path/,
    ],
    [
      output({
        apps: [
          { app: "ada", path: "/ada", branch: "main", short: "games", instructions: null },
          {
            app: "games-workspace",
            path: "/games",
            branch: "main",
            short: "games",
            instructions: null,
          },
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
    [roles({ ...kit, clearedFrom: undefined }), /games-workspace/],
    [roles({ ...kit, clearedFrom: [id.toUpperCase()] }), /games-workspace/],
    [roles({ ...kit, clearedFrom: [id, id] }), /games-workspace/],
    [roles({ ...kit, cwd: "." }), /games-workspace/],
    [roles({ ...kit, cwd: undefined }), /games-workspace/],
    [
      roles({ ...kit, instructions: "docs/roles/games-workspace.md" }),
      /games-workspace: invalid instructions path/,
    ],
    [roles({ ...kit, instructions: undefined }), /games-workspace: invalid instructions path/],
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
    env: {
      PATH: "/bin",
      CLAUDE_CODE_SESSION_ID: "a",
      CODEX_THREAD_ID: "b",
      VIBE_SESSION: "1",
      WORKSPACE_KIT_MISTRAL_ROLE: "old",
    },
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

test("wake control reads the pause from status and requires each transition confirmed", () => {
  const ck = coordinationKit({ paused: false });
  const wake = wakeControl({ ck }, "/");
  assert.equal(wake.paused(), false);
  wake.set(true);
  assert.equal(wake.paused(), true);
  wake.set(false);
  assert.deepEqual(
    ck.calls.map(({ args }) => args.join(" ")),
    ["status", "wake pause", "status", "wake resume"],
  );
  // Real output of each call.
  const real = wakeControl(
    { ck: (_root, args) => captured[args[0] === "status" ? "status-paused" : args.join("-")]! },
    "/workspace",
  );
  assert.equal(real.paused(), true);
  real.set(true);
  real.set(false);
  const stuck = wakeControl(
    { ck: () => ({ status: 0, stdout: '{"schema":1,"paused":true}' }) },
    "/",
  );
  assert.throws(() => stuck.set(false), /was not confirmed/);
  const unversioned = wakeControl({ ck: () => ({ status: 0, stdout: '{"paused":false}' }) }, "/");
  assert.throws(() => unversioned.set(false), /Unexpected coordination-kit wake output/);
});

test("role check passes or fails by exit status and carries Coordination Kit's problems", () => {
  const reply = (result: ProcessResult) => ({
    ck: (_root: string, args: string[]) => {
      assert.deepEqual(args, ["role", "check", "ada/tech"]);
      return result;
    },
  });
  const failed = roleCheck(reply(captured["role-check"]!), "/", ["ada/tech"]);
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.report.problems, [
    {
      code: "conversation-missing",
      message: "ada/art: its harness has no such conversation",
      subject: "ada/art",
    },
    {
      code: "conversation-missing",
      message: "ada/tech: its harness has no such conversation",
      subject: "ada/tech",
    },
    {
      code: "codex-socket-unavailable",
      message: "kit: the Codex control socket does not answer",
      subject: "kit",
    },
    {
      code: "conversation-missing",
      message: "workspace: its harness has no such conversation",
      subject: "workspace",
    },
  ]);
  assert.deepEqual(failed.report.warnings, []);
  const checked = (ok: boolean, problems: unknown[], fields = {}) =>
    JSON.stringify({
      schema: 1,
      ok,
      problems,
      revision: 3,
      roles: [{ address: "ada/tech", harness: "claude", conversation: id, bound: true }],
      warnings: [],
      ...fields,
    });
  const missing = { code: "conversation-missing", message: "m", subject: "ada/tech" };
  const passed = roleCheck(reply({ status: 0, stdout: checked(true, []) }), "/", ["ada/tech"]);
  assert.equal(passed.passed, true);
  assert.deepEqual(passed.report.problems, []);
  for (const result of [
    { status: 1, stdout: checked(true, []) },
    { status: 1, stdout: checked(false, []) },
    { status: 0, stdout: checked(true, [missing]) },
    { status: 1, stdout: checked(false, [{ code: "conversation-missing" }]) },
    { status: 1, stdout: checked(false, [{ ...missing, line: 0 }]) },
    { status: 0, stdout: checked(true, [], { warnings: undefined }) },
    { status: 0, stdout: checked(true, [], { schema: 2 }) },
    { status: 0, stdout: '{"roles":[]}' },
  ]) {
    assert.throws(
      () => roleCheck(reply(result), "/", ["ada/tech"]),
      /Unexpected coordination-kit role check output/,
      result.stdout,
    );
  }
  assert.throws(
    () => roleCheck(reply({ status: 2, stdout: "", stderr: "usage\n" }), "/", ["ada/tech"]),
    /coordination-kit role check failed: usage$/,
  );
  assert.throws(
    () => roleCheck(reply({ status: 1, stdout: "not json" }), "/", ["ada/tech"]),
    /role check printed invalid JSON/,
  );
});

test("coordination check returns its report on exit 0 or 1 and an error otherwise", () => {
  const reply = (result: ProcessResult) => ({
    ck: (_root: string, args: string[]) => {
      assert.deepEqual(args, ["check"]);
      return result;
    },
  });
  assert.deepEqual(coordinationCheck(reply(captured.check!), "/"), capturedJson("check"));
  const failed = coordinationCheck(reply(captured["check-problems"]!), "/");
  assert.deepEqual("error" in failed ? failed : failed.problems, [
    {
      code: "instructions-missing",
      message: "role ada/art has no instructions: create /workspace/docs/roles/art.md",
      subject: "ada",
      path: "../docs/roles/art.md",
    },
  ]);
  const report = (ok: boolean, fields = {}) =>
    JSON.stringify({ schema: 1, ok, apps: [], problems: [], warnings: [], ...fields });
  const deprecated = { code: "config-deprecated", message: "m", path: "coordination-kit.json" };
  const warned = coordinationCheck(
    reply({ status: 0, stdout: report(true, { warnings: [deprecated] }) }),
    "/",
  );
  assert.deepEqual("error" in warned ? warned : warned.warnings, [deprecated]);
  assert.deepEqual(coordinationCheck(reply({ status: 1, stdout: report(true) }), "/"), {
    error: "unexpected coordination-kit check output (exit 1)",
  });
  assert.deepEqual(coordinationCheck(reply({ status: 1, stdout: report(false) }), "/"), {
    error: "unexpected coordination-kit check output (exit 1)",
  });
  assert.deepEqual(
    coordinationCheck(reply({ status: 0, stdout: report(true, { warnings: [{}] }) }), "/"),
    { error: "unexpected coordination-kit check output (exit 0)" },
  );
  assert.deepEqual(coordinationCheck(reply({ status: 0, stdout: "not json" }), "/"), {
    error: "unexpected coordination-kit check output (exit 0)",
  });
  assert.deepEqual(
    coordinationCheck(reply({ status: 3, stdout: "", stderr: '{"error":"config-missing"}' }), "/"),
    { error: '{"error":"config-missing"}' },
  );
});

test("handoff show yields an open handoff's target harness and roles, and refuses others", () => {
  const ids: Record<string, string> = {
    "handoff-show-completed": "ho-2",
    "handoff-show-cancelled": "ho-3",
    "handoff-show-missing": "ho-9",
  };
  const show = (name: string) =>
    readHandoff({ ck: () => captured[name]! }, "/workspace", ids[name] ?? "ho-1");
  for (const state of ["preparing", "sent"]) {
    assert.deepEqual(show(`handoff-show-${state}`), {
      id: "ho-1",
      state,
      to: "codex",
      roles: ["ada/art", "ada/tech"],
    });
  }
  for (const [name, handoff, state] of [
    ["handoff-show-completed", "ho-2", "completed"],
    ["handoff-show-cancelled", "ho-3", "cancelled"],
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
    (error: Refusal) => error.code === "handoff-missing" && error.detail.handoff === "ho-9",
  );
  // The refusal is the last line on stderr.
  assert.throws(
    () =>
      readHandoff(
        {
          ck: () => ({
            status: 3,
            stderr: 'coordination-kit: note\n{"error":"handoff-missing"}\n',
          }),
        },
        "/",
        "ho-9",
      ),
    (error: Refusal) => error.code === "handoff-missing",
  );
  // Another handoff's record, or unexpected output, is not read as the requested one.
  assert.throws(
    () => normaliseHandoff(capturedJson("handoff-show-sent"), "ho-2"),
    /Unexpected coordination-kit handoff show output/,
  );
  assert.throws(
    () =>
      readHandoff({ ck: () => ({ status: 2, stderr: "coordination-kit: usage\n" }) }, "/", "ho-1"),
    /coordination-kit handoff show failed: coordination-kit: usage/,
  );
});

test("completed Codex handoff accepts the recorded target from Coordination Kit 24.0.0", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./testing/coordination-kit-24.0.0.json", import.meta.url), "utf8"),
  ) as Record<string, ProcessResult>;
  const handoff = readHandoff(
    { ck: () => fixture["handoff-show-completed"]! },
    "/scratch/ws",
    "ho-1",
    true,
  );
  const roles = readRoleList(
    {
      ck: () => ({
        status: 0,
        stdout: JSON.stringify(currentRoleListFixture(JSON.parse(fixture["role-list"]!.stdout!))),
      }),
    },
    "/scratch/ws",
  );
  assert.deepEqual(handoff, {
    id: "ho-1",
    state: "completed",
    to: "codex",
    roles: ["workspace-kit"],
    targets: { "workspace-kit": id },
  });
  assert.equal(
    roles.roles["workspace-kit"]?.conversations.codex,
    handoff.targets?.["workspace-kit"],
  );
  assert.equal(roles.roles["workspace-kit"]?.harness, handoff.to);
  assert.equal(roles.roles["workspace-kit"]?.short, "ws-kit");
  assert.throws(
    () => normaliseHandoff(capturedJson("handoff-show-completed"), "ho-2", true),
    (error: Refusal) => error.code === "handoff-closed",
  );
});

test("role list requires the current Mistral binding and native proof fields", () => {
  const raw = output();
  const role = raw.roles[0]!;
  delete role.conversations.mistral;
  assert.throws(() => normaliseRoleList(raw), /Unexpected coordination-kit role list output/);
  role.harness = "mistral";
  role.conversations.mistral = id;
  assert.equal(normaliseRoleList(raw).roles[role.address]?.harness, "mistral");
  assert.equal(normaliseRoleList(raw).roles[role.address]?.conversations.mistral, id);
  role.conversations.mistral = "not-a-uuid";
  assert.throws(() => normaliseRoleList(raw), /Unexpected coordination-kit role list output/);
  role.conversations.mistral = id;
  delete role.mistralSession;
  assert.throws(() => normaliseRoleList(raw), /Unexpected coordination-kit role list output/);
  role.mistralSession = { nativeId: id, cwd: "/games", pid: 12, startTime: "1001" };
  assert.deepEqual(normaliseRoleList(raw).roles[role.address]?.mistralSession, role.mistralSession);
  role.mistralSession = { nativeId: id, cwd: "/games", pid: 12, startTime: 1001 };
  assert.throws(() => normaliseRoleList(raw), /Unexpected coordination-kit role list output/);
  assert.throws(
    () => normaliseRoleList(capturedJson("role-list")),
    /Unexpected coordination-kit role list output/,
  );
});

test("real Coordination Kit 24.2.0 role list records exact Vibe proof across handoff, clear and exit", () => {
  // Captured from the disposable Vibe 3.2.7 native frontend integration, source CK 43babfa.
  const raw = JSON.parse(
    readFileSync(
      new URL("./testing/coordination-kit-24.2.0-role-list.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, { roles: FixtureRole[] }>;
  // Add the launch directory that the current contract requires.
  const stages = ["initial", "held", "active", "cleared", "inactive"].map((stage) =>
    normaliseRoleList({
      ...raw[stage],
      roles: raw[stage]!.roles.map((role) => ({ ...role, claudeLaunchCwd: role.cwd })),
    }),
  );
  const [initial, held, active, cleared, inactive] = stages.map(
    (stage) => stage.roles["vibe-fixture"]!,
  );
  assert.equal(initial!.harness, "claude");
  assert.equal(initial!.conversations.mistral, null);
  assert.equal(initial!.mistralSession, null);
  assert.equal(held!.harness, "claude");
  assert.ok(held!.mistralSession);
  assert.equal(held!.mistralSession.nativeId, held!.conversations.mistral);
  assert.equal(held!.mistralSession.cwd, held!.cwd);
  assert.equal(active!.harness, "mistral");
  assert.deepEqual(active!.mistralSession, held!.mistralSession);
  assert.equal(active!.conversations.mistral, held!.conversations.mistral);
  assert.ok(cleared!.mistralSession);
  assert.equal(cleared!.mistralSession.nativeId, cleared!.conversations.mistral);
  assert.notEqual(cleared!.conversations.mistral, active!.conversations.mistral);
  assert.equal(cleared!.mistralSession.pid, held!.mistralSession.pid);
  assert.equal(cleared!.mistralSession.startTime, held!.mistralSession.startTime);
  assert.equal(inactive!.conversations.mistral, cleared!.conversations.mistral);
  assert.equal(inactive!.mistralSession, null);
  assert.equal(stages[4]!.revision, stages[3]!.revision);
  for (const stage of stages) {
    assert.equal(stage.roles.coordinator!.conversations.mistral, null);
    assert.equal(stage.roles.coordinator!.mistralSession, null);
  }
});

test("only the exact fresh Vibe target binding permits one revision change", () => {
  const before = normaliseRoleList(output());
  const after = structuredClone(before);
  after.revision++;
  after.roles["games-workspace"]!.conversations.mistral = id;
  after.roles["games-workspace"]!.mistralSession = {
    nativeId: id,
    cwd: "/games",
    pid: 1,
    startTime: "100",
  };
  assert.equal(exactFreshTargetBinding(before, after, "games-workspace", "mistral", id), true);
  after.roles["ada/tech"]!.cwd = "/unexpected";
  assert.equal(exactFreshTargetBinding(before, after, "games-workspace", "mistral", id), false);
  after.roles["ada/tech"]!.cwd = before.roles["ada/tech"]!.cwd;
  after.revision++;
  assert.equal(exactFreshTargetBinding(before, after, "games-workspace", "mistral", id), false);
});

test("fresh Claude target join clears only its prior Claude lineage and changes one revision", () => {
  const before = normaliseRoleList(output());
  const role = before.roles["games-workspace"]!;
  role.harness = "codex";
  role.clearedFrom = [id];
  const fresh = "98765432-1234-1234-1234-123456789abc";
  const after = structuredClone(before);
  after.revision++;
  after.roles[role.address]!.conversations.claude = fresh;
  after.roles[role.address]!.clearedFrom = [];
  assert.equal(exactFreshTargetBinding(before, after, role.address, "claude", fresh), true);
  // An unrelated role or an unexpected lineage change still fences the next launch.
  after.roles["ada/tech"]!.clearedFrom = [id];
  assert.equal(exactFreshTargetBinding(before, after, role.address, "claude", fresh), false);
  after.roles["ada/tech"]!.clearedFrom = [];
  after.roles[role.address]!.clearedFrom = [id];
  assert.equal(exactFreshTargetBinding(before, after, role.address, "claude", fresh), false);
});

test("only the exact inactive Mistral binding can pass the resume guard", () => {
  const role = "games-workspace";
  const facts = { address: role, harness: "mistral", conversation: id, bound: true, exists: null };
  const issue = { code: "conversation-unknown", message: "Unknown conversation", subject: role };
  const report = {
    schema: 1,
    ok: false,
    revision: 7,
    roles: [facts],
    problems: [issue],
    warnings: [],
  };
  const expected = { revision: 7, conversation: id };
  const reply = (raw: unknown) => ({ ck: () => ({ status: 1, stdout: JSON.stringify(raw) }) });
  assert.equal(roleCheckBlock(reply(report), "/games", role, expected), null);
  assert.ok(roleCheckBlock(reply(report), "/games", role));
  for (const changed of [
    { revision: 8 },
    { roles: [{ ...facts, address: "other" }] },
    { roles: [{ ...facts, harness: "claude" }] },
    { roles: [{ ...facts, conversation: "other" }] },
    { roles: [{ ...facts, bound: false }] },
    { roles: [{ ...facts, exists: false }] },
    { roles: [facts, facts] },
    { problems: [{ ...issue, code: "conversation-missing" }] },
    { problems: [{ ...issue, subject: "other" }] },
    { problems: [issue, issue] },
  ]) {
    assert.ok(roleCheckBlock(reply({ ...report, ...changed }), "/games", role, expected));
  }
});
