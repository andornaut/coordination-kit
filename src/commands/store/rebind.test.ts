import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { connectControl } from "../../adapters/codex/rpc.ts";
import { main } from "../../cli.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import {
  listHolds,
  listQuestions,
  openQuestion,
  setHold,
} from "../../store/decisions/questions.ts";
import { ART, GAME, storeFixture, TECH, TECH_CODEX } from "../../store/testStore.ts";
import { readWorkRecord, startWork } from "../../store/work-records/work.ts";

vi.mock("../../adapters/codex/rpc.ts", async (original) => ({
  ...(await original<typeof import("../../adapters/codex/rpc.ts")>()),
  connectControl: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

const ROLE = `${GAME}/art`;
const NEW = "00000000-0000-4000-8000-0000000000e1";
const NEXT = "00000000-0000-4000-8000-0000000000e2";
const REF = { repository: GAME, id: "ar-0001" };
const PROJECT = "00000000-0000-4000-8000-000000000071";
const OTHER_PROJECT = "00000000-0000-4000-8000-000000000072";

function setup(role = ROLE) {
  const fixture = storeFixture((roles) => {
    if (role === "game-kit") {
      roles[role] = { conversations: { codex: ART }, harness: "codex", ownership: "active" };
      delete roles[ROLE];
    }
  });
  if (role === "game-kit") {
    mkdirSync(join(fixture.base, role), { recursive: true });
  }
  const thread = {
    id: NEW,
    cwd: join(fixture.base, role === "game-kit" ? role : GAME),
    name: null,
    source: "cli",
    parentThreadId: null,
    status: { type: "idle" },
    projectId: null,
  };
  function native(
    change: Record<string, unknown> = {},
    loaded: unknown = { data: [NEW], nextCursor: null },
    predecessor: Record<string, unknown> = {},
  ) {
    let firstRead = true;
    const call = vi.fn(async (method: string, params: unknown) => {
      if (method !== "thread/read") {
        return loaded;
      }
      if (firstRead) {
        firstRead = false;
        return {
          thread: { ...thread, id: (params as { threadId: string }).threadId, ...predecessor },
        };
      }
      return { thread: { ...thread, ...change } };
    });
    const close = vi.fn();
    vi.mocked(connectControl).mockResolvedValueOnce({ call, close });
    return { call, close };
  }
  const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: fixture.root,
        env: { CODEX_CONTROL_SOCKET: "/fixture/control.sock", PATH: process.env.PATH, ...env },
        out: (line) => (out += line),
        err: (line) => (err += line),
      },
      ["--root", fixture.root, ...args],
    );
    return { code, err, json: out ? JSON.parse(out) : null };
  };
  const rebind = (from = ART, to = NEW, env: NodeJS.ProcessEnv = {}) =>
    run(["role", "rebind", role, "--from", from, "--to", to], env);
  const read = <T>(fn: (store: Store) => T): T => {
    const store = Store.forLayout(TEST_CONTEXT, fixture.layout);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };
  return { ...fixture, native, rebind, run, read };
}

describe("role rebind", () => {
  it("rebinds once and retains role-owned state and native question provenance", async () => {
    const { layout, native, read, rebind, run } = setup();
    const actor = { role: ROLE, nativeId: ART };
    read((store) => {
      openQuestion(store, actor, {
        id: "q-reset",
        title: "Continue?",
        codex: { thread: ART },
        harness: "codex",
      });
      setHold(store, actor, { id: "h-reset", reason: "Pause", scope: "role" });
      startWork(store, actor, { ref: REF, owner: ROLE, parent: null });
    });
    const before = read((store) => ({
      questions: listQuestions(store, { role: ROLE }),
      holds: listHolds(store),
      work: readWorkRecord(store, REF),
    }));
    const old = readRegistry(layout);
    const rpc = native();
    const result = await rebind();
    expect(result).toMatchObject({
      code: 0,
      json: {
        schema: 1,
        role: ROLE,
        conversation: NEW,
        bound: true,
        duplicate: false,
        replaced: { from: ART, revision: old.revision + 1 },
      },
    });
    expect(rpc.call.mock.calls).toEqual([
      ["thread/read", { includeTurns: false, threadId: ART }],
      ["thread/read", { includeTurns: false, threadId: NEW }],
      ["thread/loaded/list", { limit: 100 }],
    ]);
    expect(rpc.close).toHaveBeenCalledOnce();
    const after = readRegistry(layout);
    expect(after.roles[ROLE]).toEqual({
      ...old.roles[ROLE],
      conversations: { codex: NEW },
      codexResetFrom: [ART],
    });
    expect(
      read((store) => ({
        questions: listQuestions(store, { role: ROLE }),
        holds: listHolds(store),
        work: readWorkRecord(store, REF),
      })),
    ).toEqual(before);
    expect(read((store) => store.event(`session.started:rebind:${NEW}`))).toMatchObject({
      payload: { nativeId: NEW, replaced: ART, role: ROLE },
    });
    expect((await rebind()).json).toMatchObject({
      role: ROLE,
      conversation: NEW,
      bound: false,
      duplicate: true,
      seq: result.json.seq,
    });
    expect(await rebind(NEXT, NEW)).toMatchObject({
      code: 3,
      err: expect.stringContaining("rebind-source-mismatch"),
    });
    expect(readRegistry(layout)).toEqual(after);
    expect(connectControl).toHaveBeenCalledTimes(1);
    expect((await run(["role", "list", ROLE])).json.roles[0]).toMatchObject({
      codexResetFrom: [ART],
    });
    expect((await run(["msg", "inbox"], { CODEX_THREAD_ID: ART })).err).toContain("caller-unbound");
    expect((await run(["msg", "inbox"], { CODEX_THREAD_ID: NEW })).code).toBe(0);
    native({ id: NEXT }, { data: [NEXT], nextCursor: null });
    expect((await rebind(NEW, NEXT, { CODEX_THREAD_ID: NEW })).code).toBe(0);
    expect(readRegistry(layout).roles[ROLE]!.codexResetFrom).toEqual([ART, NEW]);
    expect((await rebind(ART, NEXT)).err).toContain("rebind-source-mismatch");
  });

  it("bounds lineage, preserves a held phase and clears lineage on unrelated replacement", async () => {
    const { layout, native, rebind, run } = setup();
    const chain = Array.from(
      { length: 16 },
      (_, n) => `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`,
    );
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[ROLE]!.codexResetFrom = chain;
      draft.roles[ROLE]!.phase = "held";
    });
    native();
    expect((await rebind()).code).toBe(0);
    expect(readRegistry(layout).roles[ROLE]).toMatchObject({
      phase: "held",
      codexResetFrom: [...chain.slice(1), ART],
    });
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      delete draft.roles[ROLE]!.phase;
    });
    expect((await run(["role", "join", ROLE, "--replace"], { CODEX_THREAD_ID: NEXT })).code).toBe(
      0,
    );
    expect(readRegistry(layout).roles[ROLE]!.codexResetFrom).toBeUndefined();
    expect((await run(["role", "list", ROLE])).json.roles[0]).toMatchObject({ codexResetFrom: [] });
  });

  it("reuses the current session when pruning removed the reset receipt", async () => {
    const { layout, native, read, rebind, run } = setup();
    native();
    expect((await rebind()).code).toBe(0);
    const joined = await run(["role", "join", ROLE], { CODEX_THREAD_ID: NEW });
    expect(joined.code).toBe(0);
    expect((await run(["store", "prune"])).code).toBe(0);
    const before = read((store) => ({
      events: store.events(),
      head: store.head(),
      latest: store.index.get("sessions", [ROLE]),
    }));
    expect(read((store) => store.event(`session.started:rebind:${NEW}`))).toBeUndefined();
    expect(before.latest).toMatchObject({ harness: "codex", native_id: NEW });
    expect(before.events).toHaveLength(1);
    expect(before.events[0]!.key).not.toBe(`session.started:rebind:${NEW}`);
    const registry = readRegistry(layout);
    expect((await rebind()).json).toMatchObject({
      bound: false,
      conversation: NEW,
      duplicate: true,
      seq: before.latest!.seq,
    });
    expect(
      read((store) => ({
        events: store.events(),
        head: store.head(),
        latest: store.index.get("sessions", [ROLE]),
      })),
    ).toEqual(before);
    expect(readRegistry(layout)).toEqual(registry);
    expect(connectControl).toHaveBeenCalledTimes(1);
    expect((await rebind(NEXT, NEW)).err).toContain("rebind-source-mismatch");
  });

  it("repairs an interrupted session receipt only for the exact registry predecessor", async () => {
    const { layout, read, rebind } = setup();
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[ROLE]!.conversations.codex = NEW;
      draft.roles[ROLE]!.codexResetFrom = [ART];
    });
    expect((await rebind(NEXT, NEW)).err).toContain("rebind-source-mismatch");
    expect((await rebind()).json).toMatchObject({ bound: false, duplicate: true });
    expect(read((store) => store.event(`session.started:rebind:${NEW}`))).toMatchObject({
      payload: { replaced: ART, nativeId: NEW },
    });
    expect(connectControl).not.toHaveBeenCalled();
  });

  it.each([
    { cwd: "/wrong" },
    { name: "named" },
    { parentThreadId: ART },
    { status: { type: "notLoaded" } },
    { id: NEXT },
    { archived: true },
    { projectId: "wrong" },
  ])("refuses unverified native thread %j", async (change) => {
    const { layout, native, read, rebind } = setup();
    const before = readRegistry(layout);
    native(change);
    expect(await rebind()).toMatchObject({
      code: 3,
      err: expect.stringContaining("rebind-thread-unverified"),
    });
    expect(readRegistry(layout)).toEqual(before);
    expect(read((store) => store.events())).toEqual([]);
  });

  it.each([null, PROJECT])(
    "rebinds a grouped predecessor to target project %s",
    async (projectId) => {
      const { layout, native, rebind } = setup();
      const before = readRegistry(layout);
      native({ projectId }, undefined, { projectId: PROJECT });
      expect((await rebind()).code).toBe(0);
      expect(readRegistry(layout).host).toEqual(before.host);
      expect(readRegistry(layout).roles[ROLE]?.conversations.codex).toBe(NEW);
    },
  );

  it("rebinds a single-role app at the shared directory and preserves its checkout", async () => {
    const { base, layout, native, rebind, root, run } = setup("game-kit");
    const before = readRegistry(layout);
    native({ cwd: root }, undefined, { cwd: root, projectId: PROJECT });
    expect((await rebind()).code).toBe(0);
    const { roles } = readRegistry(layout);
    expect(roles["game-kit"]?.conversations.codex).toBe(NEW);
    expect(roles[`${GAME}/tech`]).toEqual(before.roles[`${GAME}/tech`]);
    expect((await run(["role", "list", "game-kit"])).json.roles).toMatchObject([
      { cwd: join(base, "game-kit"), codexNativeCwd: root },
    ]);
  });

  it.each([ROLE, "game-kit"])("refuses a directory outside the scope of %s", async (role) => {
    const { base, native, rebind, root } = setup(role);
    native({ cwd: role === ROLE ? root : join(base, GAME) });
    expect((await rebind()).err).toContain("rebind-thread-unverified");
  });

  it.each([
    [PROJECT, OTHER_PROJECT],
    [null, PROJECT],
  ] as const)("refuses a reset from project %s to %s", async (projectId, targetProject) => {
    const { layout, native, read, rebind } = setup();
    const before = readRegistry(layout);
    native({ projectId: targetProject }, undefined, { projectId });
    expect((await rebind()).err).toContain("rebind-thread-unverified");
    expect(readRegistry(layout)).toEqual(before);
    expect(read((store) => store.events())).toEqual([]);
  });

  it.each([{ id: NEXT }, { cwd: "/wrong" }, { parentThreadId: NEW }, { projectId: "bad" }])(
    "refuses an unverified predecessor %j",
    async (predecessor) => {
      const { layout, native, read, rebind } = setup();
      const before = readRegistry(layout);
      native({}, undefined, predecessor);
      expect((await rebind()).err).toContain("rebind-thread-unverified");
      expect(readRegistry(layout)).toEqual(before);
      expect(read((store) => store.events())).toEqual([]);
    },
  );

  it("refuses a fresh reset when the predecessor cannot be read", async () => {
    const { layout, read, rebind } = setup();
    const before = readRegistry(layout);
    vi.mocked(connectControl).mockResolvedValueOnce({
      call: async () => {
        throw new Error("predecessor unavailable");
      },
      close: () => {},
    });
    expect((await rebind()).err).toContain("rebind-native-unavailable");
    expect(readRegistry(layout)).toEqual(before);
    expect(read((store) => store.events())).toEqual([]);
  });

  it("refuses stale, malformed, cross-role and unlisted threads and an open handoff", async () => {
    const { layout, native, rebind, run } = setup();
    const before = readRegistry(layout);
    expect((await rebind(NEXT, NEW)).err).toContain("rebind-source-mismatch");
    expect((await rebind(ART, "bad")).err).toContain("invalid-native-id");
    expect((await rebind(ART, ART)).err).toContain("invalid-native-id");
    expect((await rebind(ART, TECH_CODEX)).err).toContain("caller-bound");
    expect((await rebind(ART, NEW, { CLAUDE_CODE_SESSION_ID: TECH })).err).toContain("not-owner");
    expect(connectControl).not.toHaveBeenCalled();
    native({}, { data: [], nextCursor: null });
    expect((await rebind()).err).toContain("rebind-thread-unverified");
    expect(readRegistry(layout)).toEqual(before);
    expect((await run(["handoff", "open", "--harness", "claude", ROLE])).code).toBe(0);
    expect((await rebind()).err).toContain("role-in-handoff");
  });

  it("rejects a registry revision change while proving the thread", async () => {
    const { base, layout, read, rebind } = setup();
    vi.mocked(connectControl).mockResolvedValueOnce({
      call: async (method, params) => {
        if (method === "thread/read") {
          return {
            thread: {
              id: (params as { threadId: string }).threadId,
              name: null,
              cwd: join(base, GAME),
              source: "cli",
              status: { type: "idle" },
            },
          };
        }
        updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, () => {});
        return { data: [NEW], nextCursor: null };
      },
      close: () => {},
    });
    expect((await rebind()).err).toContain("registry-conflict");
    expect(readRegistry(layout).roles[ROLE]!.conversations.codex).toBe(ART);
    expect(read((store) => store.events())).toEqual([]);
  });
});
