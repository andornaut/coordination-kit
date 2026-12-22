import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { connectControl } from "../../adapters/codex/rpc.ts";
import { main } from "../../cli.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/crews.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import {
  listHolds,
  listQuestions,
  openQuestion,
  setHold,
} from "../../store/decisions/questions.ts";
import { closeMessage, sendMessage } from "../../store/messages/messages.ts";
import { takeAll } from "../../store/messages/testInbox.ts";
import { ART, COORDINATOR, GAME, storeFixture, TECH, TECH_CODEX } from "../../store/testStore.ts";
import { takeAs } from "../../store/work-records/testWork.ts";
import { readWorkRecord } from "../../store/work-records/work.ts";

vi.mock("../../adapters/codex/rpc.ts", async (original) => ({
  ...(await original<typeof import("../../adapters/codex/rpc.ts")>()),
  connectControl: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

const CREW = `${GAME}/art`;
const SESSION = "archie-art";
const NEW = "00000000-0000-4000-8000-0000000000e1";
const NEXT = "00000000-0000-4000-8000-0000000000e2";
const MESSAGE = "00000000-0000-4000-8000-0000000000e3";
const REF = { repository: GAME, id: "ar-0001" };
const PROJECT = "00000000-0000-4000-8000-000000000071";
const OTHER_PROJECT = "00000000-0000-4000-8000-000000000072";

/** The Codex session of `crew` has the conversation ART. */
function setup(crew = CREW) {
  const fixture = storeFixture((sessions) => {
    sessions.push({ conversation: TECH_CODEX, crew: `${GAME}/tech`, harness: "codex" });
    if (crew === "game-kit") {
      sessions.find(({ crew }) => crew === CREW)!.crew = crew;
    }
  });
  const name = crew === "game-kit" ? crew : SESSION;
  if (crew === "game-kit") {
    mkdirSync(join(fixture.base, crew), { recursive: true });
  }
  const thread = {
    id: NEW,
    cwd: join(fixture.base, crew === "game-kit" ? crew : GAME),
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
    run(["session", "rebind", name, "--from", from, "--to", to], env);
  const read = <T>(fn: (store: Store) => T): T => {
    const store = Store.forLayout(TEST_CONTEXT, fixture.layout);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };
  const session = () => sessionNamed(readRegistry(fixture.layout), name)!;
  return { ...fixture, native, read, rebind, run, session };
}

describe("session rebind", () => {
  it("rebinds once and retains the crew's state and native question provenance", async () => {
    const { layout, native, read, rebind, run, session } = setup();
    const actor = { crew: CREW, conversation: ART };
    read((store) => {
      openQuestion(store, actor, {
        id: "q-reset",
        title: "Continue?",
        codex: { thread: ART },
        harness: "codex",
      });
      setHold(store, actor, { id: "h-reset", reason: "Pause", scope: "crew" });
      takeAs(store, actor, { ref: REF, owner: CREW, parent: null });
      sendMessage(
        store,
        { conversation: COORDINATOR, crew: "game-coordinator" },
        { body: "Start.", id: MESSAGE, session: SESSION, to: CREW },
      );
      takeAll(store, actor, SESSION);
      closeMessage(store, actor, MESSAGE);
    });
    const before = read((store) => ({
      questions: listQuestions(store, { crew: CREW }),
      holds: listHolds(store),
      work: readWorkRecord(store, REF),
    }));
    const old = readRegistry(layout);
    const rpc = native();
    const result = await rebind();
    expect(result).toMatchObject({
      code: 0,
      json: {
        conversation: NEW,
        crew: CREW,
        schema: 1,
        session: SESSION,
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
    expect(session()).toEqual({
      ...sessionNamed(old, SESSION),
      codexResetFrom: [ART],
      conversation: NEW,
    });
    expect(
      read((store) => ({
        questions: listQuestions(store, { crew: CREW }),
        holds: listHolds(store),
        work: readWorkRecord(store, REF),
      })),
    ).toEqual(before);
    expect(read((store) => store.event(`session.started:rebind:${NEW}`))).toMatchObject({
      payload: { conversation: NEW, replaced: ART, crew: CREW, session: SESSION },
    });
    expect((await rebind()).json).toMatchObject({
      conversation: NEW,
      session: SESSION,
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
    const listed = (await run(["crew", "list"])).json.crews;
    expect(listed.find(({ address }: { address: string }) => address === CREW)).toMatchObject({
      sessions: [{ codexResetFrom: [ART], name: SESSION }],
    });
    expect((await run(["msg", "inbox"], { CODEX_THREAD_ID: ART })).err).toContain("caller-unbound");
    // The reset conversation takes the session's newest message again, once.
    expect((await run(["msg", "inbox"], { CODEX_THREAD_ID: NEW })).json).toMatchObject({
      messages: [{ id: MESSAGE, state: "taken" }],
    });
    expect(read((store) => store.events({ kinds: ["msg.returned"] }).length)).toBe(1);
    native({ id: NEXT }, { data: [NEXT], nextCursor: null });
    expect((await rebind(NEW, NEXT, { CODEX_THREAD_ID: NEW })).code).toBe(0);
    expect(session().codexResetFrom).toEqual([ART, NEW]);
    expect((await rebind(ART, NEXT)).err).toContain("rebind-source-mismatch");
  });

  it("keeps the newest 16 reset predecessors", async () => {
    const { layout, native, rebind, session } = setup();
    const chain = Array.from(
      { length: 16 },
      (_, n) => `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`,
    );
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.sessions.find(({ name }) => name === SESSION)!.codexResetFrom = chain;
    });
    native();
    expect((await rebind()).code).toBe(0);
    expect(session().codexResetFrom).toEqual([...chain.slice(1), ART]);
  });

  it("reuses the current session when pruning removed the reset receipt", async () => {
    const { layout, native, read, rebind, run } = setup();
    native();
    expect((await rebind()).code).toBe(0);
    const joined = await run(["crew", "join", CREW], { CODEX_THREAD_ID: NEW });
    expect(joined.code).toBe(0);
    expect((await run(["store", "prune"])).code).toBe(0);
    const before = read((store) => ({
      events: store.events(),
      head: store.head(),
      latest: store.index.get("sessions", [SESSION]),
    }));
    expect(read((store) => store.event(`session.started:rebind:${NEW}`))).toBeUndefined();
    expect(before.latest).toMatchObject({ harness: "codex", conversation: NEW });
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
        latest: store.index.get("sessions", [SESSION]),
      })),
    ).toEqual(before);
    expect(readRegistry(layout)).toEqual(registry);
    expect(connectControl).toHaveBeenCalledTimes(1);
    expect((await rebind(NEXT, NEW)).err).toContain("rebind-source-mismatch");
  });

  it("repairs an interrupted session receipt only for the exact registry predecessor", async () => {
    const { layout, read, rebind } = setup();
    read((store) => {
      sendMessage(
        store,
        { conversation: COORDINATOR, crew: "game-coordinator" },
        {
          body: "Start.",
          id: MESSAGE,
          session: SESSION,
          to: CREW,
        },
      );
    });
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      const record = draft.sessions.find(({ name }) => name === SESSION)!;
      record.conversation = NEW;
      record.codexResetFrom = [ART];
    });
    expect((await rebind(NEXT, NEW)).err).toContain("rebind-source-mismatch");
    expect((await rebind()).json).toMatchObject({ bound: false, duplicate: true });
    expect(read((store) => store.event(`session.started:rebind:${NEW}`))).toMatchObject({
      payload: { replaced: ART, conversation: NEW },
    });
    expect(read((store) => store.events({ kinds: ["msg.returned"] }).length)).toBe(1);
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
      const { native, rebind, session } = setup();
      native({ projectId }, undefined, { projectId: PROJECT });
      expect((await rebind()).code).toBe(0);
      expect(session().conversation).toBe(NEW);
    },
  );

  it("rebinds a single-crew app at the shared directory and preserves its checkout", async () => {
    const { base, native, rebind, root, run, session } = setup("game-kit");
    native({ cwd: root }, undefined, { cwd: root, projectId: PROJECT });
    expect((await rebind()).code).toBe(0);
    expect(session().conversation).toBe(NEW);
    const listed = (await run(["crew", "list"])).json.crews;
    expect(listed.find(({ address }: { address: string }) => address === "game-kit")).toMatchObject(
      {
        codexNativeCwd: root,
        cwd: join(base, "game-kit"),
      },
    );
  });

  it.each([CREW, "game-kit"])("refuses a directory outside the scope of %s", async (crew) => {
    const { base, native, rebind, root } = setup(crew);
    native({ cwd: crew === CREW ? root : join(base, GAME) });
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

  it("refuses stale, malformed, another session's and unlisted threads", async () => {
    const { layout, native, rebind } = setup();
    const before = readRegistry(layout);
    expect((await rebind(NEXT, NEW)).err).toContain("rebind-source-mismatch");
    expect((await rebind(ART, "bad")).err).toContain("invalid-conversation-id");
    expect((await rebind(ART, ART)).err).toContain("invalid-conversation-id");
    expect((await rebind(ART, TECH_CODEX)).err).toContain("caller-bound");
    expect((await rebind(ART, NEW, { CLAUDE_CODE_SESSION_ID: TECH })).err).toContain("not-owner");
    expect(connectControl).not.toHaveBeenCalled();
    native({}, { data: [], nextCursor: null });
    expect((await rebind()).err).toContain("rebind-thread-unverified");
    expect(readRegistry(layout)).toEqual(before);
  });

  it("rejects a registry revision change while proving the thread", async () => {
    const { base, layout, read, rebind, session } = setup();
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
    expect(session().conversation).toBe(ART);
    expect(read((store) => store.events())).toEqual([]);
  });
});
