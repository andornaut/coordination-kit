import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appsForRoles,
  ckJson,
  controlSocket,
  normaliseQuestionList,
  normaliseRoleList,
  pendingQuestionRoles,
  readRoleList,
  roleCheck,
  wakeControl,
  workspaceLayout,
} from "../scripts/coordination-cli.mjs";
import { coordinationKit, roleEntry } from "./fixtures/coordination-kit.mjs";

const id = "12345678-1234-1234-1234-123456789abc";
const output = (fields = {}) => ({
  revision: 7,
  root: "/games",
  stateDir: "/games/.coordination-kit",
  codexControlSocket: "/run/codex.sock",
  apps: [
    { app: "ada", path: "/ada" },
    { app: "games-workspace", path: null },
  ],
  roles: [
    roleEntry("games-workspace", {
      conversations: { claude: id },
      worktree: "/games",
      cwd: "/games",
    }),
    roleEntry("ada/tech", {
      app: "ada",
      role: "tech",
      conversations: { codex: id },
      worktree: "/ada/.worktrees/tech",
      cwd: "/ada",
    }),
  ],
  ...fields,
});

test("role list output is keyed by address and supplies the layout", () => {
  const list = normaliseRoleList(output());
  assert.equal(list.revision, 7);
  assert.deepEqual(Object.keys(list.roles), ["games-workspace", "ada/tech"]);
  assert.deepEqual(list.roles["games-workspace"].conversations, {
    claude: id,
    codex: null,
  });
  assert.equal(list.roles["games-workspace"].app, "games-workspace");
  assert.deepEqual(appsForRoles(list, ["ada/tech", "games-workspace"]), [
    "ada",
    "games-workspace",
  ]);
  assert.equal(controlSocket(list), "/run/codex.sock");
  assert.equal(
    controlSocket(normaliseRoleList(output({ codexControlSocket: null }))),
    null,
  );
  assert.deepEqual(workspaceLayout(list), {
    root: "/games",
    varDir: "/games/.coordination-kit",
    handoffsDir: "/games/.coordination-kit/handoffs",
  });
  assert.deepEqual(list.apps, {
    ada: { app: "ada", path: "/ada" },
    "games-workspace": { app: "games-workspace", path: null },
  });
});

test("role list output that breaks the contract is refused", () => {
  const [kit] = output().roles;
  const roles = (...entries) => output({ roles: entries });
  for (const [raw, detail] of [
    [output({ revision: -1 }), /revision/],
    [output({ root: "games" }), /root/],
    [output({ stateDir: undefined }), /stateDir/],
    [output({ codexControlSocket: undefined }), /codexControlSocket/],
    [output({ roles: {} }), /roles/],
    [output({ apps: [{ app: "ada", path: "ada" }] }), /app ada/],
    [roles(kit, kit), /duplicate games-workspace/],
    [roles({ ...kit, app: null }), /games-workspace/],
    [roles({ ...kit, harness: "other" }), /games-workspace/],
    [roles({ ...kit, conversations: { claude: id } }), /games-workspace/],
    [roles({ ...kit, cwd: "." }), /games-workspace/],
    [roles({ ...kit, worktree: "edits" }), /games-workspace/],
  ])
    assert.throws(
      () => normaliseRoleList(raw),
      (error) =>
        /Unexpected coordination-kit role list output/.test(error.message) &&
        detail.test(error.message),
    );
});

test("the CLI port runs as the workspace operator and reports failures", () => {
  const seen = [];
  const ports = {
    env: { PATH: "/bin", CLAUDE_CODE_SESSION_ID: "a", CODEX_THREAD_ID: "b" },
    ck: (root, args, env) => {
      seen.push({ root, args, env });
      return { status: 0, stdout: JSON.stringify(output()) };
    },
  };
  assert.equal(readRoleList(ports, "/games").revision, 7);
  assert.deepEqual(seen, [
    { root: "/games", args: ["role", "list"], env: { PATH: "/bin" } },
  ]);
  assert.throws(
    () => readRoleList(ports, "/elsewhere"),
    /reported root \/games for \/elsewhere/,
  );
  assert.throws(
    () =>
      ckJson(
        { ck: () => ({ status: 1, stderr: "coordination-kit: busy\n" }) },
        "/",
        ["role", "list"],
      ),
    /coordination-kit role list failed: coordination-kit: busy$/,
  );
  assert.throws(
    () =>
      ckJson({ ck: () => ({ status: 0, stdout: "text" }) }, "/", [
        "role",
        "list",
      ]),
    /printed invalid JSON/,
  );
});

test("pending question roles come from the question list", () => {
  const question = (role, state) => ({
    id: `q-${role}`,
    role,
    state,
    title: "t",
  });
  const ck = coordinationKit({
    questions: [question("ada/tech", "pending"), question("kit", "answered")],
  });
  assert.deepEqual([...pendingQuestionRoles({ ck }, "/")], ["ada/tech"]);
  assert.deepEqual(ck.calls[0].args, [
    "question",
    "list",
    "--state",
    "pending",
  ]);
  assert.deepEqual(normaliseQuestionList({ schema: 1, questions: [] }), []);
  for (const raw of [
    { questions: [] },
    { schema: 1, questions: [{ id: "q", state: "pending" }] },
  ])
    assert.throws(
      () => normaliseQuestionList(raw),
      /Unexpected coordination-kit question list output/,
    );
});

test("wake control requires Coordination Kit to confirm each transition", () => {
  const ck = coordinationKit({ paused: false });
  const wake = wakeControl({ ck }, "/");
  assert.equal(wake.paused(), false);
  wake.set(undefined, true);
  assert.equal(wake.paused(), true);
  wake.set(undefined, false);
  assert.deepEqual(
    ck.calls.map(({ args }) => args.join(" ")),
    ["wake status", "wake pause", "wake status", "wake resume"],
  );
  const stuck = wakeControl(
    { ck: () => ({ status: 0, stdout: '{"paused":true}' }) },
    "/",
  );
  assert.throws(() => stuck.set(undefined, false), /was not confirmed/);
});

test("role check passes or fails by exit status and refuses other exits", () => {
  const reply = (status, stdout, stderr = "") => ({
    ck: (root, args) => {
      assert.deepEqual(args, ["role", "check", "ada/tech"]);
      return { status, stdout, stderr };
    },
  });
  assert.deepEqual(roleCheck(reply(0, '{"roles":[]}'), "/", ["ada/tech"]), {
    passed: true,
    report: { roles: [] },
  });
  assert.equal(roleCheck(reply(1, "{}"), "/", ["ada/tech"]).passed, false);
  assert.throws(
    () => roleCheck(reply(2, "", "usage\n"), "/", ["ada/tech"]),
    /coordination-kit role check failed: usage$/,
  );
  assert.throws(
    () => roleCheck(reply(1, "not json"), "/", ["ada/tech"]),
    /role check printed invalid JSON/,
  );
});
