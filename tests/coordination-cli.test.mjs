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
  wakeControl,
} from "../scripts/coordination-cli.mjs";
import { coordinationKit, roleEntry } from "./fixtures/coordination-kit.mjs";

const id = "12345678-1234-1234-1234-123456789abc";

test("role list output is keyed by address with explicit null fields", () => {
  const list = normaliseRoleList({
    revision: 7,
    roles: [
      roleEntry("games-workspace", { conversations: { claude: id } }),
      roleEntry("ada/tech", {
        app: "ada",
        role: "tech",
        default: false,
        conversations: { codex: id, claude: null },
        worktree: "../ada/.worktrees/tech",
        cwd: "../ada",
        controlSocket: "/run/codex.sock",
      }),
    ],
  });
  assert.equal(list.revision, 7);
  assert.deepEqual(Object.keys(list.roles), ["games-workspace", "ada/tech"]);
  assert.deepEqual(list.roles["games-workspace"].conversations, {
    claude: id,
    codex: null,
  });
  assert.equal(list.roles["games-workspace"].controlSocket, null);
  assert.equal(list.roles["ada/tech"].app, "ada");
  assert.deepEqual(appsForRoles(list, ["ada/tech", "games-workspace"]), [
    "ada",
  ]);
  assert.equal(controlSocket(list), "/run/codex.sock");
});

test("role list output that breaks the assumed shape is refused", () => {
  const valid = roleEntry("kit");
  for (const [raw, detail] of [
    [{ roles: [] }, /revision/],
    [{ revision: -1, roles: [] }, /revision/],
    [{ revision: 1, roles: {} }, /roles/],
    [{ revision: 1, roles: [valid, valid] }, /duplicate kit/],
    [{ revision: 1, roles: [{ ...valid, harness: "other" }] }, /kit/],
    [{ revision: 1, roles: [{ ...valid, default: "yes" }] }, /kit/],
    [{ revision: 1, roles: [{ ...valid, conversations: null }] }, /kit/],
    [{ revision: 1, roles: [{ ...valid, cwd: "" }] }, /kit/],
    [{ revision: 1, roles: [{ ...valid, controlSocket: "rel.sock" }] }, /kit/],
  ])
    assert.throws(
      () => normaliseRoleList(raw),
      (error) =>
        /Unexpected coordination-kit role list output/.test(error.message) &&
        detail.test(error.message),
    );
});

test("the control socket is absent without Codex roles and must be unique", () => {
  const list = (...sockets) =>
    normaliseRoleList({
      revision: 1,
      roles: sockets.map((socket, index) =>
        roleEntry(`role-${index}`, { controlSocket: socket }),
      ),
    });
  assert.equal(controlSocket(list(null, undefined)), null);
  assert.equal(controlSocket(list("/a.sock", "/a.sock", null)), "/a.sock");
  assert.throws(
    () => controlSocket(list("/a.sock", "/b.sock")),
    /more than one Codex control socket/,
  );
});

test("the CLI port runs as the workspace operator and reports failures", () => {
  const seen = [];
  const ports = {
    env: { PATH: "/bin", CLAUDE_CODE_SESSION_ID: "a", CODEX_THREAD_ID: "b" },
    ck: (root, args, env) => {
      seen.push({ root, args, env });
      return { status: 0, stdout: '{"revision":2,"roles":[]}' };
    },
  };
  assert.deepEqual(readRoleList(ports, "/workspace"), {
    revision: 2,
    roles: {},
  });
  assert.deepEqual(seen, [
    { root: "/workspace", args: ["role", "list"], env: { PATH: "/bin" } },
  ]);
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
    ["wakes status", "wakes pause", "wakes status", "wakes resume"],
  );
  const stuck = wakeControl(
    { ck: () => ({ status: 0, stdout: '{"paused":true}' }) },
    "/",
  );
  assert.throws(() => stuck.set(undefined, false), /was not confirmed/);
});
