import assert from "node:assert/strict";

import { test } from "vitest";

import { UsageError } from "./command-line.ts";
import { runProjectCommand } from "./project-command.ts";
import { Refusal } from "./refusal.ts";
import { parseCommand } from "./testing/command.ts";
import { coordinationKit, crew, type FixtureState } from "./testing/coordination-kit.ts";

const root = process.cwd();
const project = "00000000-0000-4000-8000-000000000010";
const socket = "/run/fixture-codex.sock";
const id1 = "00000000-0000-4000-8000-000000000001";
const id2 = "00000000-0000-4000-8000-000000000002";
const id3 = "00000000-0000-4000-8000-000000000003";
const id4 = "00000000-0000-4000-8000-000000000004";
const id5 = "00000000-0000-4000-8000-000000000005";
const thread1 = { threadId: id1, cwd: "/fixture/app", nativeCwd: "/fixture/app" };
const thread2 = { threadId: id2, cwd: "/fixture/app", nativeCwd: "/fixture/app" };
const request = (command: string, ...args: string[]) =>
  parseCommand([command, "--root", root, "--project", project, ...args]);

function fixture() {
  const state: FixtureState = {
    revision: 1,
    codexControlSocket: socket,
    crews: [
      crew(
        "app/b",
        { cwd: "/fixture/app" },
        { conversation: id2 },
        { harness: "claude", conversation: id4 },
      ),
      crew("app/a", { cwd: "/fixture/app" }, { conversation: id1 }),
      crew("other", {}, { conversation: id3 }),
    ],
  };
  const membership = new Map([
    [id1, "prior"],
    [id2, project],
    [id3, "other-project"],
  ]);
  const calls: {
    threads: { threadId: string; cwd: string }[];
    assign: boolean;
  }[] = [];
  const output: string[] = [];
  const before = { mutate: () => {}, report: () => {} };
  const ports = {
    ck: coordinationKit(state),
    readFile: () => '{"schema":6}',
    output: (value: string) => output.push(value),
    codexProject: async (
      actualSocket: string,
      projectId: string,
      threads: { threadId: string; cwd: string }[],
      assign: boolean,
      beforeAssign?: () => void,
    ) => {
      assert.equal(actualSocket, socket);
      assert.equal(projectId, project);
      calls.push({ threads, assign });
      const rows = [];
      for (const thread of threads) {
        const previousProjectId = membership.get(thread.threadId) ?? null;
        if (assign && previousProjectId !== project) {
          before.mutate();
          assert(beforeAssign);
          beforeAssign();
          membership.set(thread.threadId, project);
        }
        rows.push({
          ...thread,
          projectId: membership.get(thread.threadId) ?? null,
          previousProjectId,
        });
      }
      before.report();
      return { project: { id: projectId, name: "Fixture" }, threads: rows };
    },
  };
  return { calls, state, membership, output, ports, before };
}

test("project check reports the native membership of the selected Codex sessions", async () => {
  const { calls, membership, output, ports } = fixture();
  assert.equal(await runProjectCommand(ports, request("project-check", "app-b", "app-a")), 1);
  assert.deepEqual(calls, [{ threads: [thread1, thread2], assign: false }]);
  assert.deepEqual(JSON.parse(output[0]!), {
    schema: 2,
    revision: 1,
    project: { id: project, name: "Fixture" },
    ok: false,
    threads: [
      { name: "app-a", ...thread1, projectId: "prior", previousProjectId: "prior" },
      { name: "app-b", ...thread2, projectId: project, previousProjectId: project },
    ],
  });
  assert.equal(membership.get(id1), "prior");
});

test("assignment is narrowly scoped, rechecks the sessions before writes and reports previous membership", async () => {
  const { calls, membership, output, ports } = fixture();
  assert.equal(await runProjectCommand(ports, request("project-assign", "app-a", "app-b")), 0);
  assert.deepEqual(calls, [{ threads: [thread1, thread2], assign: true }]);
  assert.equal(membership.get(id1), project);
  assert.equal(membership.get(id2), project);
  assert.equal(membership.get(id3), "other-project");
  assert.deepEqual(
    ports.ck.calls.map(({ args }) => args),
    [
      ["crew", "list"],
      ["crew", "list"],
      ["crew", "list"],
    ],
  );
  assert.equal(JSON.parse(output[0]!).threads[0].previousProjectId, "prior");
  assert.equal(await runProjectCommand(ports, request("project-check", "app-a", "app-b")), 0);
  assert.equal(JSON.parse(output[1]!).ok, true);
});

test("a crew selects only its Codex sessions", async () => {
  const { calls, ports } = fixture();
  assert.equal(await runProjectCommand(ports, request("project-check", "--crew", "app/b")), 0);
  assert.deepEqual(calls, [{ threads: [thread2], assign: false }]);
});

test("the commands require an explicit project and selection", () => {
  for (const command of ["project-check", "project-assign"]) {
    for (const args of [
      [],
      ["--project", project],
      ["--project", "", "app"],
      ["--project", "not-a-uuid", "app"],
      ["app"],
    ]) {
      assert.throws(() => parseCommand([command, ...args]), UsageError);
    }
  }
});

test("an unusable selection is refused before any native call", async () => {
  for (const [names, code, change] of [
    [["app-a", "missing"], "unknown-session"],
    [["app-b-2"], "project-session-unsupported"],
    [["--crew", "missing"], "unknown-crew"],
    [
      ["app-a"],
      "project-socket-unavailable",
      (state: FixtureState) => (state.codexControlSocket = null),
    ],
  ] as [string[], string, ((state: FixtureState) => void)?][]) {
    const { calls, ports, state } = fixture();
    change?.(state);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runProjectCommand(ports, request("project-assign", ...names)), { code });
    assert.deepEqual(calls, []);
  }
});

test("each assignment checks the socket, harness, conversation and directory again", async () => {
  for (const change of [
    (state) => (state.codexControlSocket = "/run/other.sock"),
    ({ crews }) => (crews[1]!.sessions[0]!.harness = "claude"),
    ({ crews }) => (crews[1]!.sessions[0]!.conversation = id5),
    ({ crews }) => crews[1]!.sessions.pop(),
    ({ crews }) =>
      Object.assign(crews[1]!, { cwd: "/x", claudeLaunchCwd: "/x", codexNativeCwd: "/x" }),
  ] as ((state: FixtureState) => unknown)[]) {
    const { before, membership, output, ports, state } = fixture();
    before.mutate = () => change(state);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      runProjectCommand(ports, request("project-assign", "app-a", "app-b")),
      Refusal,
    );
    assert.equal(membership.get(id1), "prior");
    assert.deepEqual(output, []);
  }
});

test("a changed session during a batch stops its next mutation and keeps the completed assignment", async () => {
  const { before, membership, output, ports, state } = fixture();
  membership.set(id2, "another-project");
  let mutations = 0;
  before.mutate = () => {
    mutations += 1;
    if (mutations === 2) {
      state.crews[1]!.sessions[0]!.conversation = id5;
    }
  };
  await assert.rejects(runProjectCommand(ports, request("project-assign", "app-a", "app-b")), {
    code: "project-sessions-changed",
  });
  assert.equal(membership.get(id1), project);
  assert.equal(membership.get(id2), "another-project");
  assert.deepEqual(output, []);
});

test("check and no-op assign refuse stale native readback when a session changes", async () => {
  for (const command of ["project-check", "project-assign"]) {
    const { before, membership, output, ports, state } = fixture();
    membership.set(id1, project);
    before.report = () => {
      state.crews[1]!.sessions[0]!.conversation = id5;
    };
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runProjectCommand(ports, request(command, "app-a", "app-b")), {
      code: "project-sessions-changed",
    });
    assert.deepEqual(output, []);
  }
});
