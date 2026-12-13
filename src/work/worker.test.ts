import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { readCodexSpawn } from "../adapters/codex/lineage.ts";
import { type FakeControl, startFakeControl } from "../adapters/codex/testControlSocket.ts";
import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../core/testFixtures.ts";
import { Store } from "../store/db.ts";
import { listHolds, listQuestions, openQuestion, setHold } from "../store/decisions/questions.ts";
import { GAME, liveFixture, ROLES, workFile } from "./testLive.ts";

const PARENT = "00000000-0000-4000-8000-0000000000e1";
const ART_CODEX = "00000000-0000-4000-8000-0000000000e2";
const CHILD = "00000000-0000-4000-8000-0000000000e3";
const STRANGER = "00000000-0000-4000-8000-0000000000e4";
const SHA = "0123456789abcdef0123456789abcdef01234567";

type Row = Record<string, unknown>;

function thread(id: string, parent: string | null, spawnParent: string | null = parent): Row {
  return {
    id,
    parentThreadId: parent,
    ...(spawnParent === null
      ? {}
      : { source: { subAgent: { thread_spawn: { depth: 1, parent_thread_id: spawnParent } } } }),
    status: { type: "active" },
    updatedAt: 1,
  };
}

/** Tech and art on Codex: tech's binding is PARENT and art's is ART_CODEX. */
function codexFixture() {
  return liveFixture(
    {
      game: {
        "sg-0001": workFile("sg-0001", "Parent item", "approved"),
        "sg-0002": workFile("sg-0002", "Worker slice", "approved"),
        "sg-0003": workFile("sg-0003", "Held slice", "approved"),
      },
    },
    (roles) => {
      roles[ROLES.tech] = { ...roles[ROLES.tech], conversations: { codex: PARENT } };
      roles[ROLES.tech]!.harness = "codex";
      roles[ROLES.art] = { ...roles[ROLES.art], conversations: { codex: ART_CODEX } };
      roles[ROLES.art]!.harness = "codex";
    },
  );
}

const controls: FakeControl[] = [];

afterEach(async () => {
  await Promise.all(controls.splice(0).map((control) => control.close()));
});

/** A control socket whose `thread/read` answers from `threads`, keyed by thread ID. */
async function serve(base: string, threads: Record<string, Row>): Promise<FakeControl> {
  const control = await startFakeControl(mkdtempSync(join(base, "control-")), (method, params) =>
    method === "thread/read" && typeof params.threadId === "string"
      ? Object.hasOwn(threads, params.threadId)
        ? { result: { thread: threads[params.threadId] } }
        : { error: { code: -32600, message: "thread not found" } }
      : { error: { code: -32601, message: "unsupported" } },
  );
  controls.push(control);
  return control;
}

async function run(
  fixture: ReturnType<typeof liveFixture>,
  env: NodeJS.ProcessEnv,
  ...argv: string[]
): Promise<{ exit: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const exit = await main(
    {
      cwd: fixture.game,
      env: { COORDINATION_KIT_ROOT: fixture.root, PATH: process.env.PATH, ...env },
      err: (text) => {
        err += text;
      },
      out: (text) => {
        out += text;
      },
    },
    argv,
  );
  return { err, exit, out };
}

function storeState(fixture: ReturnType<typeof liveFixture>) {
  const layout = loadLayout(fixture.root);
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    return {
      holds: listHolds(store),
      questions: listQuestions(store),
      registry: readFileSync(layout.registryFile, "utf8"),
      starts: store.events({ kinds: ["work.started"] }).map(({ actor, payload }) => ({
        actor,
        id: payload.id,
        parent: payload.parent,
      })),
    };
  } finally {
    store.close();
  }
}

describe("a Codex worker with app-server lineage", () => {
  const linked = ["work", "start", "sg-0002", "--parent", `${GAME}:sg-0001`, "--worker", "dewey"];

  it("starts its parent's linked approved work, records evidence and readies it", async () => {
    const fixture = codexFixture();
    const native = await serve(fixture.base, { [CHILD]: thread(CHILD, PARENT) });
    const env = { CODEX_CONTROL_SOCKET: native.path, CODEX_THREAD_ID: CHILD };
    const parentEnv = { CODEX_THREAD_ID: PARENT };
    expect((await run(fixture, parentEnv, "work", "start", "sg-0001")).exit).toBe(EXIT_OK);

    const started = await run(fixture, env, ...linked);
    expect(started.exit, started.err).toBe(EXIT_OK);
    expect(JSON.parse(started.out)).toMatchObject({
      owner: ROLES.tech,
      record: { parent: { id: "sg-0001", repository: GAME }, state: "started" },
    });
    expect(native.calls.filter(({ method }) => method === "thread/read")).toEqual([
      { method: "thread/read", params: { includeTurns: false, threadId: CHILD } },
    ]);
    expect(storeState(fixture).starts.at(-1)).toEqual({
      actor: { nativeId: CHILD, role: ROLES.tech, worker: "dewey" },
      id: "sg-0002",
      parent: { id: "sg-0001", repository: GAME },
    });
    const history = await run(fixture, {}, "work", "history", "sg-0002");
    expect(JSON.parse(history.out)).toMatchObject({
      events: [{ actor: ROLES.tech, kind: "work.started", worker: "dewey" }],
    });

    const evidence = ["work", "evidence", "sg-0002", "--stage", "implemented", "--sha", SHA];
    expect((await run(fixture, env, ...evidence, "--worker", "dewey")).exit).toBe(EXIT_OK);
    expect((await run(fixture, env, "work", "ready", "sg-0002", "--worker", "dewey")).exit).toBe(
      EXIT_OK,
    );
    const refused = { err: "coordination-kit: caller-unbound\n", exit: EXIT_INVALID };
    // Neither finish nor unlinked start accepts a child proof.
    expect(await run(fixture, env, "work", "finish", "sg-0002", "--worker", "dewey")).toMatchObject(
      refused,
    );
    expect(await run(fixture, env, "work", "start", "sg-0003", "--worker", "dewey")).toMatchObject(
      refused,
    );
  });

  it("does not probe an ambient unbound conversation for ordinary work", async () => {
    const fixture = codexFixture();
    const native = await serve(fixture.base, {});
    const env = { CODEX_CONTROL_SOCKET: native.path, CODEX_THREAD_ID: STRANGER };
    const parent = `${GAME}:sg-0001`;
    expect((await run(fixture, env, "work", "start", "sg-0002", "--parent", parent)).exit).toBe(
      EXIT_OK,
    );
    const evidence = ["work", "evidence", "sg-0002", "--stage", "implemented", "--sha", SHA];
    expect((await run(fixture, env, ...evidence)).exit).toBe(EXIT_OK);
    expect((await run(fixture, env, "work", "ready", "sg-0002")).exit).toBe(EXIT_OK);
    expect(native.calls).toEqual([]);
    expect(storeState(fixture).starts.at(-1)?.actor).toEqual({ nativeId: null, role: ROLES.tech });
  });

  it("refuses a child of another parent", async () => {
    const fixture = codexFixture();
    expect((await run(fixture, { CODEX_THREAD_ID: PARENT }, "work", "start", "sg-0001")).exit).toBe(
      EXIT_OK,
    );
    // An unregistered parent proves nothing.
    let native = await serve(fixture.base, { [CHILD]: thread(CHILD, STRANGER) });
    let env = { CODEX_CONTROL_SOCKET: native.path, CODEX_THREAD_ID: CHILD };
    expect(await run(fixture, env, ...linked)).toMatchObject({
      err: "coordination-kit: caller-unbound\n",
      exit: EXIT_INVALID,
    });
    await native.close();
    // A verified child of art is art's worker, not tech's.
    native = await serve(fixture.base, { [CHILD]: thread(CHILD, ART_CODEX) });
    env = { CODEX_CONTROL_SOCKET: native.path, CODEX_THREAD_ID: CHILD };
    expect(await run(fixture, env, ...linked)).toMatchObject({
      err: "coordination-kit: not-owner\n",
      exit: EXIT_INVALID,
    });
    expect(storeState(fixture).starts.map(({ id }) => id)).toEqual(["sg-0001"]);
  });

  it("refuses a claimed lineage that the app-server does not confirm", async () => {
    const fixture = codexFixture();
    expect((await run(fixture, { CODEX_THREAD_ID: PARENT }, "work", "start", "sg-0001")).exit).toBe(
      EXIT_OK,
    );
    const native = await serve(fixture.base, {
      [CHILD]: thread(CHILD, PARENT, STRANGER),
      [STRANGER]: thread(STRANGER, null, null),
    });
    const refused = { err: "coordination-kit: caller-unbound\n", exit: EXIT_INVALID };
    const socket = { CODEX_CONTROL_SOCKET: native.path };
    // The spawn source names a different parent from the row.
    expect(await run(fixture, { ...socket, CODEX_THREAD_ID: CHILD }, ...linked)).toMatchObject(
      refused,
    );
    // A root thread has no parent.
    expect(await run(fixture, { ...socket, CODEX_THREAD_ID: STRANGER }, ...linked)).toMatchObject(
      refused,
    );
    // An unknown thread, an explicit ID, a label and an unreachable socket prove nothing.
    const unknown = "00000000-0000-4000-8000-0000000000e5";
    expect(await run(fixture, { ...socket, CODEX_THREAD_ID: unknown }, ...linked)).toMatchObject(
      refused,
    );
    const reads = native.calls.filter(({ method }) => method === "thread/read").length;
    expect(
      await run(fixture, { ...socket, CODEX_THREAD_ID: CHILD }, ...linked, "--native-id", CHILD),
    ).toMatchObject(refused);
    expect(
      await run(fixture, { ...socket, CODEX_THREAD_ID: CHILD }, ...linked.slice(0, -1), PARENT),
    ).toMatchObject(refused);
    expect(native.calls.filter(({ method }) => method === "thread/read").length).toBe(reads + 1);
    const missing = { CODEX_CONTROL_SOCKET: join(fixture.base, "absent.sock") };
    expect(await run(fixture, { ...missing, CODEX_THREAD_ID: CHILD }, ...linked)).toMatchObject(
      refused,
    );
    expect(storeState(fixture).starts.map(({ id }) => id)).toEqual(["sg-0001"]);
  });

  it("leaves the parent binding, holds and questions unchanged", async () => {
    const fixture = codexFixture();
    const layout = loadLayout(fixture.root);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const tech = { nativeId: PARENT, role: ROLES.tech };
    setHold(store, tech, { id: "h-slice", reason: "Waiting", scope: "work:sg-0003" });
    openQuestion(store, tech, { id: "q-slice", title: "Which slice first?" });
    store.close();
    const before = storeState(fixture);
    const native = await serve(fixture.base, { [CHILD]: thread(CHILD, PARENT) });
    const env = { CODEX_CONTROL_SOCKET: native.path, CODEX_THREAD_ID: CHILD };

    expect(
      (await run(fixture, env, "work", "start", "sg-0002", "--parent", `${GAME}:sg-0001`)).exit,
    ).toBe(EXIT_OK);
    expect(
      await run(fixture, env, "work", "start", "sg-0003", "--parent", `${GAME}:sg-0001`),
    ).toMatchObject({ err: "coordination-kit: work-held\n", exit: EXIT_INVALID });

    const after = storeState(fixture);
    expect(after.registry).toBe(before.registry);
    expect(after.holds).toEqual(before.holds);
    expect(after.questions).toEqual(before.questions);
    expect(after.holds).toHaveLength(1);
    expect(after.questions).toHaveLength(1);
    expect(after.starts).toHaveLength(1);
    // The parent's own binding still writes as itself.
    expect((await run(fixture, { CODEX_THREAD_ID: PARENT }, "work", "start", "sg-0001")).exit).toBe(
      EXIT_OK,
    );
    expect(storeState(fixture).starts.at(-1)?.actor).toEqual({
      nativeId: PARENT,
      role: ROLES.tech,
    });
  });
});

describe("readCodexSpawn", () => {
  const client = (response: unknown) => ({
    call: () => Promise.resolve(response),
    close: () => undefined,
  });

  it("returns the exact spawn parent with a stable evidence digest", async () => {
    const row = thread(CHILD, PARENT);
    const spawn = await readCodexSpawn(client({ thread: row }), CHILD, Infinity);
    expect(spawn).toMatchObject({ parentThreadId: PARENT, threadId: CHILD });
    expect(spawn?.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await readCodexSpawn(client({ thread: { ...row, status: {} } }), CHILD, 0)).toEqual(
      spawn,
    );
  });

  it("rejects mismatched, parentless and malformed rows", async () => {
    const responses = [
      { thread: thread(STRANGER, PARENT) },
      { thread: thread(CHILD, null, null) },
      { thread: thread(CHILD, CHILD) },
      { thread: thread(CHILD, PARENT, STRANGER) },
      { thread: { ...thread(CHILD, PARENT), source: { subAgent: "spawned" } } },
      { thread: null },
      null,
    ];
    const spawns = await Promise.all(
      responses.map((response) => readCodexSpawn(client(response), CHILD, Infinity)),
    );
    expect(spawns).toEqual(responses.map(() => null));
    expect(
      await readCodexSpawn(client({ thread: thread("child", PARENT) }), "child", 0),
    ).toBeNull();
  });
});
