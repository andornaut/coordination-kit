import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, it, onTestFinished } from "vitest";

import { NativeConnectionError, type RpcClient, RpcError } from "../../adapters/codex/rpc.ts";
import { ControlSocketPathError } from "../../adapters/shared/endpoints.ts";
import { init } from "../../commands/project/init.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { scratchDirectory, TEST_CLOCK, TEST_CONTEXT, TEST_GIT } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/crews.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
import { Store } from "../db.ts";
import { setHold } from "../decisions/questions.ts";
import { ART, COORDINATOR, fakeCodex, TECH, TECH_CODEX } from "../testStore.ts";
import { closeMessage, sendMessage } from "./messages.ts";
import { wakeRecipient, wakeState } from "./wake.ts";

const crew = "sample/builder";
const SESSION = "sample-builder";
const sender = { conversation: COORDINATOR, crew: "sample/reviewer" };
const PROJECT = "00000000-0000-4000-8000-000000000071";
const OTHER_PROJECT = "00000000-0000-4000-8000-000000000072";
const OTHER_THREAD = "00000000-0000-4000-8000-000000000073";

// One initialized project with a Codex session in each crew; each case works on its own copy.
let template: string;

beforeAll(async () => {
  template = scratchDirectory("standalone-wake-");
  TEST_GIT(template, ["init", "-q", "-b", "main"]);
  writeFileSync(join(template, ".gitignore"), "/.*-kit/\n.worktrees/\n");
  const io = { cwd: template, env: {}, err: () => {}, out: () => {} };
  expect(
    await init(io, template, ["--app", "sample", "--crew", "builder", "--crew", "reviewer"]),
  ).toBe(0);
  registerSessions(loadLayout(template), [
    { conversation: TECH, crew, harness: "codex" },
    { conversation: COORDINATOR, crew: sender.crew, harness: "codex" },
  ]);
});

/** The builder session's conversation. */
function conversation(layout: ReturnType<typeof loadLayout>): string | undefined {
  return sessionNamed(readRegistry(layout), SESSION)?.conversation;
}

function setup(unloaded?: "null" | "missing") {
  const root = scratchDirectory("standalone-wake-");
  cpSync(template, root, { recursive: true });
  // The crew's conversation runs in its app's directory in the primary checkout.
  const cwd = root;
  const layout = loadLayout(root);
  const before = readRegistry(layout);
  const store = Store.forLayout(TEST_CONTEXT, layout);
  onTestFinished(() => store.close());
  setHold(store, sender, { id: "independent", scope: "crew", reason: "review" });
  const send = (id: string) => sendMessage(store, sender, { to: crew, id, body: "private" });
  send("00000000-0000-4000-8000-000000000001");
  const native = fakeCodex(TECH_CODEX);
  const thread = (id: string, projectId?: string | null) => ({
    id,
    name: "Build",
    cwd,
    source: unloaded ? "vscode" : "cli",
    ...(projectId !== undefined ? { projectId } : unloaded ? { projectId: null } : {}),
    parentThreadId: null,
  });
  const state = {
    healthy: false,
    unavailable: false,
    refused: false,
    listed: 0,
    readProjects: new Map<string, string | null>(),
    archived: [thread(TECH), thread(ART)],
    live: [thread(TECH_CODEX)],
    next: [] as ReturnType<typeof thread>[],
    incomplete: false,
    onList: () => {},
  };
  const client: RpcClient = {
    close() {},
    call(method, raw) {
      const params = raw as Record<string, unknown>;
      if (method === "thread/list") {
        state.listed++;
        if (state.healthy) {
          throw new Error("inventory unavailable");
        }
        expect(params).toMatchObject({
          cwd,
          modelProviders: [],
          sourceKinds: ["cli", "vscode", "exec", "appServer"],
        });
        state.onList();
        if (params.archived) {
          return Promise.resolve({ data: state.archived, nextCursor: null });
        }
        if (state.incomplete) {
          return Promise.resolve({ data: state.live });
        }
        if (params.cursor === "next") {
          return Promise.resolve({ data: state.next, nextCursor: null });
        }
        return Promise.resolve({ data: state.live, nextCursor: state.next.length ? "next" : null });
      }
      if (method === "thread/read") {
        const id = params.threadId as string;
        if (state.refused && id === TECH) {
          throw new RpcError({ code: -32600 });
        }

        if (unloaded && id === TECH) {
          return Promise.resolve({
            thread: {
              ...thread(id, state.readProjects.get(id)),
              ...(unloaded === "null" ? { canAcceptDirectInput: null } : {}),
              status: { type: "notLoaded" },
            },
          });
        }
        return Promise.resolve({
          thread: {
            ...thread(id, state.readProjects.get(id)),
            canAcceptDirectInput: id !== TECH ? !state.unavailable : state.healthy,
            status: { type: "idle" },
          },
        });
      }
      if (method === "thread/queue/add") {
        expect(conversation(layout)).toBe(params.threadId);
      }
      return native.client.call(method, raw);
    },
  };
  const wake = () =>
    wakeRecipient(
      { layout, store, env: {}, ports: { connect: () => Promise.resolve(client) } },
      crew,
    );
  return { state, store, layout, before, thread, send, wake, adds: native.adds };
}

describe("standalone Codex wake recovery", () => {
  it("skips inventory until the outstanding session is unavailable, then rebinds it", async () => {
    const { adds, before, layout, send, state, store, wake } = setup();
    const dir = join(layout.varDir, "checkpoints", crew);
    mkdirSync(dir, { recursive: true });
    const checkpoint = join(dir, "current.md");
    writeFileSync(checkpoint, "keep");
    state.healthy = true;
    expect((await wake()).status).toBe("accepted");
    send("00000000-0000-4000-8000-000000000002");
    expect((await wake()).status).toBe("coalesced");
    expect(state.listed).toBe(0);
    expect(readRegistry(layout)).toEqual(before);
    // A closed message to the session alone returns to it with the new conversation.
    const started = "00000000-0000-4000-8000-000000000003";
    sendMessage(store, sender, { body: "Start.", id: started, session: SESSION, to: crew });
    closeMessage(store, { conversation: TECH, crew }, started);
    state.healthy = false;
    expect((await wake()).status).toBe("accepted");
    expect(store.index.get("messages", [started])?.state).toBe("sent");
    expect(adds().map((p) => p.threadId)).toEqual([TECH, TECH_CODEX]);
    expect(readRegistry(layout)).toEqual({
      ...before,
      revision: before.revision + 1,
      sessions: before.sessions.map((session) =>
        session.name === SESSION ? { ...session, conversation: TECH_CODEX } : session,
      ),
    });
    expect(readFileSync(checkpoint, "utf8")).toBe("keep");
    expect(store.index.rows("holds")).toMatchObject([{ id: "independent", state: "active" }]);
    expect(wakeState(store, crew).pending).toBe(true);
  });
  it.each(["null", "missing"] as const)(
    "recovers an unloaded VS Code root with %s direct input among five archived namesakes",
    async (unloaded) => {
      const { adds, layout, state, thread, wake } = setup(unloaded);
      state.archived.push(
        thread("00000000-0000-4000-8000-000000000011"),
        thread("00000000-0000-4000-8000-000000000012"),
        thread("00000000-0000-4000-8000-000000000013"),
      );
      expect((await wake()).status).toBe("accepted");
      expect(conversation(layout)).toBe(TECH_CODEX);
      expect(adds().map((p) => p.threadId)).toEqual([TECH_CODEX]);
    },
  );
  it.each([false, true])(
    "recovers the exact native group with refused predecessor read %s",
    async (refused) => {
      const { adds, layout, state, thread, wake } = setup("null");
      state.refused = refused;
      state.archived = [thread(TECH, PROJECT), thread(ART, OTHER_PROJECT)];
      state.live = [thread(OTHER_THREAD, OTHER_PROJECT), thread(TECH_CODEX, PROJECT)];
      state.readProjects.set(TECH, PROJECT);
      state.readProjects.set(TECH_CODEX, PROJECT);
      expect((await wake()).status).toBe("accepted");
      expect(conversation(layout)).toBe(TECH_CODEX);
      expect(adds().map((p) => p.threadId)).toEqual([TECH_CODEX]);
    },
  );
  it("selects an ungrouped replacement only from the ungrouped namesakes", async () => {
    const { adds, state, thread, wake } = setup("null");
    state.live.unshift(thread(OTHER_THREAD, OTHER_PROJECT));
    expect((await wake()).status).toBe("accepted");
    expect(adds().map((p) => p.threadId)).toEqual([TECH_CODEX]);
  });
  it.each([
    ["grouped-to-other", PROJECT, OTHER_PROJECT, OTHER_PROJECT, "codex-replacement-missing"],
    ["grouped-to-null", PROJECT, null, null, "codex-replacement-missing"],
    ["null-to-grouped", null, OTHER_PROJECT, OTHER_PROJECT, "codex-replacement-missing"],
    ["changed-replacement", PROJECT, PROJECT, OTHER_PROJECT, "codex-replacement-unverified"],
  ] as const)(
    "refuses %s archive candidates",
    async (_scenario, project, listedProject, readProject, reason) => {
      const { adds, before, layout, state, thread, wake } = setup("null");
      state.archived = [thread(TECH, project)];
      state.live = [thread(TECH_CODEX, listedProject)];
      state.readProjects.set(TECH, project);
      state.readProjects.set(TECH_CODEX, readProject);
      expect(await wake()).toMatchObject({ reason, status: "refused" });
      expect(readRegistry(layout)).toEqual(before);
      expect(adds()).toEqual([]);
    },
  );
  it("refuses a predecessor whose exact read disagrees with the archived project", async () => {
    const { adds, before, layout, state, thread, wake } = setup("null");
    state.archived = [thread(TECH, PROJECT)];
    state.readProjects.set(TECH, OTHER_PROJECT);
    expect(await wake()).toMatchObject({ reason: "codex-archive-unverified", status: "refused" });
    expect(readRegistry(layout)).toEqual(before);
    expect(adds()).toEqual([]);
  });
  it.each([
    ["not-ready", "codex-replacement-input-unavailable"],
    ["hold-race", "recipient-hold-active"],
    ["send-race", "recipient-wake-changed"],
    ["renamed", "codex-archive-title-unverified"],
    ["missing", "codex-replacement-missing"],
    ["ambiguous", "codex-replacement-ambiguous"],
    ["wrong-root", "codex-inventory-unverified"],
    ["wrong-project", "codex-inventory-unverified"],
    ["incomplete", "codex-inventory-unverified"],
    ["unproved", "codex-archive-unverified"],
    ["untitled", "codex-archive-title-unverified"],
    ["bound", "codex-replacement-already-bound"],
    ["held", "recipient-hold-active"],
  ] as const)("preserves the session and pending queue when %s", async (scenario, reason) => {
    const { adds, before, layout, send, state, store, thread, wake } = setup("null");
    switch (scenario) {
      case "renamed":
        state.archived[0]!.name = "Changed";
        break;
      case "not-ready":
        state.unavailable = true;
        break;
      case "hold-race":
        state.onList = () => {
          state.onList = () => {};
          setHold(
            store,
            { crew, conversation: TECH },
            { id: "pause", scope: "crew", reason: "hold" },
          );
        };
        break;
      case "send-race":
        state.onList = () => {
          state.onList = () => {};
          send("00000000-0000-4000-8000-000000000003");
        };
        break;
      case "missing":
        state.live[0]!.name = "Build ";
        break;
      case "ambiguous":
        state.next = [thread("00000000-0000-4000-8000-000000000055")];
        break;
      case "wrong-root":
        state.live[0]!.cwd = "/elsewhere";
        break;
      case "wrong-project":
        Object.assign(state.archived[0]!, { projectId: "other" });
        break;
      case "incomplete":
        state.incomplete = true;
        break;
      case "unproved":
        state.archived.shift();
        break;
      case "untitled":
        state.archived[0]!.name = "";
        break;
      case "bound":
        state.live = [thread(COORDINATOR)];
        break;
      case "held":
        setHold(
          store,
          { crew, conversation: TECH },
          { id: "pause", scope: "crew", reason: "hold" },
        );
        break;
    }
    expect(await wake()).toMatchObject({ status: "refused", reason });
    expect(readRegistry(layout)).toEqual(before);
    expect(wakeState(store, crew)).toEqual({ pending: true, outstanding: null });
    expect(adds()).toEqual([]);
  });
  it("can verify an archived ID after a refused read and find the replacement on the last page", async () => {
    const { adds, state, thread, wake } = setup();
    state.refused = true;
    state.next = state.live;
    state.live = [{ ...thread("00000000-0000-4000-8000-000000000055"), name: "Other" }];
    expect((await wake()).status).toBe("accepted");
    expect(adds().map((p) => p.threadId)).toEqual([TECH_CODEX]);
  });
  it("refuses a competing revision while listing", async () => {
    const { adds, before, layout, state, store, wake } = setup();
    state.onList = () => {
      state.onList = () => {};
      updateRegistry(TEST_CLOCK, layout, before.revision, (draft) => {
        draft.sessions.find(({ name }) => name === SESSION)!.conversation = ART;
      });
    };
    expect(await wake()).toMatchObject({ reason: "recipient-conversation-changed" });
    expect(conversation(layout)).toBe(ART);
    expect(wakeState(store, crew)).toEqual({ pending: true, outstanding: null });
    expect(adds()).toEqual([]);
  });
  it("names the failed native exchange and propagates an unexpected error", async () => {
    const { adds, layout, store } = setup();
    const wakeWith = (connect: () => Promise<RpcClient>) =>
      wakeRecipient({ layout, store, env: {}, ports: { connect } }, crew);
    const failing = (error: Error) => () => Promise.reject(error);
    expect(
      await wakeWith(failing(new NativeConnectionError("native connection closed"))),
    ).toMatchObject({
      reason: "codex-inventory-unverified",
      status: "refused",
    });
    expect(await wakeWith(failing(new ControlSocketPathError("environment")))).toMatchObject({
      reason: "codex-control-socket-invalid",
      status: "refused",
    });
    await expect(wakeWith(failing(new TypeError("defect")))).rejects.toThrow("defect");
    expect(adds()).toEqual([]);
  });
});
