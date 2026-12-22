import assert from "node:assert/strict";

import { test } from "vitest";

import { parseCommand, UsageError } from "./command-line.ts";
import { runProjectCommand } from "./project-command.ts";
import { Refusal } from "./refusal.ts";
import { coordinationKit, type FixtureState, roleEntry } from "./testing/coordination-kit.ts";

const root = process.cwd();
const project = "00000000-0000-4000-8000-000000000010";
const socket = "/run/fixture-codex.sock";
const id1 = "00000000-0000-4000-8000-000000000001";
const id2 = "00000000-0000-4000-8000-000000000002";
const id3 = "00000000-0000-4000-8000-000000000003";
const thread1 = { threadId: id1, cwd: "/fixture/one" };
const thread2 = { threadId: id2, cwd: "/fixture/two" };
const request = (command: string, ...args: string[]) =>
  parseCommand([command, "--root", root, "--project", project, ...args]);

function fixture() {
  const state: FixtureState = {
    revision: 1,
    codexControlSocket: socket,
    roles: [
      roleEntry("app/b", {
        app: "app",
        cwd: thread2.cwd,
        conversations: { codex: id2 },
        role: "b",
      }),
      roleEntry("app/a", {
        app: "app",
        cwd: thread1.cwd,
        conversations: { codex: id1 },
        role: "a",
      }),
      roleEntry("other", { conversations: { codex: id3 } }),
    ],
  };
  const membership = new Map([
    [id1, "prior"],
    [id2, project],
    [id3, "other-project"],
  ]);
  const calls: { threads: { threadId: string; cwd: string }[]; assign: boolean }[] = [];
  const output: string[] = [];
  const versions = { current: "24.2.2" };
  const before = { mutate: () => {}, report: () => {} };
  const ports = {
    ck: coordinationKit(state),
    readFile: () => '{"schema":6}',
    output: (value: string) => output.push(value),
    installedMessaging: () => ({
      status: "available" as const,
      version: versions.current,
      cli: "/fixture/ck",
    }),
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
  return { calls, state, membership, output, ports, versions, before };
}

test("project check uses only explicit effective Codex bindings and reports native memberships", async () => {
  const { calls, membership, output, ports, versions } = fixture();
  versions.current = "24.2.1";
  assert.equal(await runProjectCommand(ports, request("project-check", "app", "app/a")), 1);
  assert.deepEqual(calls, [{ threads: [thread1, thread2], assign: false }]);
  assert.deepEqual(JSON.parse(output[0]!), {
    schema: 1,
    revision: 1,
    project: { id: project, name: "Fixture" },
    ok: false,
    threads: [
      { role: "app/a", ...thread1, projectId: "prior", previousProjectId: "prior" },
      { role: "app/b", ...thread2, projectId: project, previousProjectId: project },
    ],
  });
  assert.equal(membership.get(id1), "prior");
});

test("assignment is narrowly scoped, rechecks the registry before writes and reports previous membership", async () => {
  const { calls, membership, output, ports } = fixture();
  assert.equal(await runProjectCommand(ports, request("project-assign", "app")), 0);
  assert.deepEqual(calls, [{ threads: [thread1, thread2], assign: true }]);
  assert.equal(membership.get(id1), project);
  assert.equal(membership.get(id2), project);
  assert.equal(membership.get(id3), "other-project");
  assert.deepEqual(
    ports.ck.calls.map(({ args }) => args),
    [
      ["role", "list"],
      ["role", "list"],
      ["role", "list"],
    ],
  );
  assert.equal(JSON.parse(output[0]!).threads[0].previousProjectId, "prior");
  assert.equal(await runProjectCommand(ports, request("project-check", "app")), 0);
  assert.equal(JSON.parse(output[1]!).ok, true);
});

test("the commands require an explicit project and address scope", () => {
  for (const command of ["project-check", "project-assign"]) {
    for (const args of [
      [],
      ["--project", project],
      ["--project", "", "app"],
      ["--project", "not-a-uuid", "app"],
      ["--project", project, "--all"],
      ["app"],
    ]) {
      assert.throws(() => parseCommand([command, ...args]), UsageError);
    }
  }
});

test("assignment refuses CK versions without the compatible project-aware release", async () => {
  const { calls, ports, versions } = fixture();
  for (const current of ["24.2.1", "24.2.2-rc.1", "25.0.0"]) {
    versions.current = current;
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      runProjectCommand(ports, request("project-assign", "app")),
      (error) => error instanceof Refusal && error.code === "project-assignment-unsupported",
    );
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(ports.ck.calls, []);
});

test("invalid and ambiguous role selection refuses before making any native call", async () => {
  for (const [change, addresses, code] of [
    [() => {}, ["app", "missing"], "unknown-address"],
    [
      (state: FixtureState) => {
        state.roles![0]!.harness = "claude";
      },
      ["app"],
      "project-role-unverified",
    ],
    [
      (state: FixtureState) => {
        state.roles![0]!.conversations.codex = "bad";
      },
      ["app"],
      "project-role-unverified",
    ],
    [
      (state: FixtureState) => {
        state.roles![0]!.conversations.codex = null;
      },
      ["app"],
      "project-role-unverified",
    ],
    [
      (state: FixtureState) => {
        state.roles![2]!.conversations.codex = id1;
      },
      ["app/a"],
      "project-thread-ambiguous",
    ],
    [
      (state: FixtureState) => {
        state.codexControlSocket = null;
      },
      ["app"],
      "project-socket-unavailable",
    ],
  ] as [(state: FixtureState) => void, string[], string][]) {
    const { calls, ports, state } = fixture();
    change(state);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runProjectCommand(ports, request("project-assign", ...addresses)), {
      code,
    });
    assert.deepEqual(calls, []);
  }
});

test("each changed assignment revalidates revision, socket, effective harness, ID, cwd and scope", async () => {
  for (const change of [
    (state: FixtureState) => {
      state.revision! += 1;
    },
    (state: FixtureState) => {
      state.codexControlSocket = "/run/other.sock";
    },
    (state: FixtureState) => {
      state.roles![1]!.harness = "claude";
    },
    (state: FixtureState) => {
      state.roles![1]!.conversations.codex = id3;
    },
    (state: FixtureState) => {
      state.roles![1]!.cwd = "/changed";
      state.roles![1]!.claudeLaunchCwd = "/changed";
    },
    (state: FixtureState) => {
      state.roles![1]!.conversations.codex = "00000000-0000-4000-8000-000000000004";
    },
    (state: FixtureState) => {
      state.roles!.push(
        roleEntry("app/c", {
          app: "app",
          role: "c",
          conversations: { codex: "00000000-0000-4000-8000-000000000004" },
        }),
      );
    },
  ]) {
    const { before, membership, output, ports, state } = fixture();
    before.mutate = () => change(state);
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runProjectCommand(ports, request("project-assign", "app")), Refusal);
    assert.equal(membership.get(id1), "prior");
    assert.deepEqual(output, []);
  }
});

test("a registry change during a batch stops its next mutation and keeps the completed assignment", async () => {
  const { before, membership, output, ports, state } = fixture();
  membership.set(id2, "another-project");
  let mutations = 0;
  before.mutate = () => {
    mutations += 1;
    if (mutations === 2) {
      state.revision! += 1;
    }
  };
  await assert.rejects(runProjectCommand(ports, request("project-assign", "app")), {
    code: "project-registry-changed",
  });
  assert.equal(membership.get(id1), project);
  assert.equal(membership.get(id2), "another-project");
  assert.deepEqual(output, []);
});

test("check and no-op assign refuse stale native readback when the registry changes", async () => {
  for (const command of ["project-check", "project-assign"]) {
    const { before, membership, output, ports, state } = fixture();
    membership.set(id1, project);
    before.report = () => {
      state.revision! += 1;
    };
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(runProjectCommand(ports, request(command, "app")), {
      code: "project-registry-changed",
    });
    assert.deepEqual(output, []);
  }
});
