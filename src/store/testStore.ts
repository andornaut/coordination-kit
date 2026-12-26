// Scratch coordinator trees with a registry for the store tests. Synthetic IDs only.
import type { RpcClient } from "../adapters/codex/rpc.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { makeFixture, TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { registerSessions, type SessionInput } from "../registry/testRegistry.ts";
import { Store } from "./db.ts";
import { recordedEvent } from "./recorded.ts";

export const COORDINATOR = "00000000-0000-4000-8000-0000000000c1";
export const TECH = "00000000-0000-4000-8000-0000000000c2";
export const TECH_CODEX = "00000000-0000-4000-8000-0000000000d2";
export const ART = "00000000-0000-4000-8000-0000000000d3";
export const GAMEPLAY = "00000000-0000-4000-8000-0000000000c4";
export const GAME = "archies-dog-walks";

interface StoreFixture {
  readonly root: string;
  readonly base: string;
  readonly layout: Layout;
}

/** Sessions: game-coordinator, tech and gameplay on Claude, and art on Codex. */
export function storeFixture(change?: (sessions: SessionInput[]) => void): StoreFixture {
  const { base, root } = makeFixture();
  const layout = loadLayout(root);
  const sessions: SessionInput[] = [
    { address: "game-coordinator", conversation: COORDINATOR },
    { address: `${GAME}/tech`, conversation: TECH },
    { address: `${GAME}/art`, conversation: ART, harness: "codex" },
    { address: `${GAME}/gameplay`, conversation: GAMEPLAY },
  ];
  change?.(sessions);
  registerSessions(layout, sessions);
  return { base, layout, root };
}

/** A new store that projects the events of `store` again. */
export function replayed(store: Store): Store {
  return Store.fromEvents(TEST_CLOCK, store.events().map(recordedEvent));
}

interface FakeCodex {
  readonly client: RpcClient;
  readonly calls: { readonly method: string; readonly params: Record<string, unknown> }[];
  adds(): Record<string, unknown>[];
}

/** An idle, question-free root thread whose queue add answers per `add`. */
export function fakeCodex(
  conversation: string,
  add: (params: Record<string, unknown>) => unknown = (params) => ({
    queuedSubmission: {
      clientUserMessageId: params.clientUserMessageId,
      id: `queue-${String(params.clientUserMessageId)}`,
      input: params.input,
    },
  }),
  source = "cli",
): FakeCodex {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client: RpcClient = {
    call(method, raw) {
      const params = (raw ?? {}) as Record<string, unknown>;
      calls.push({ method, params });
      switch (method) {
        case "thread/read":
          return Promise.resolve({
            thread: {
              canAcceptDirectInput: true,
              id: conversation,
              parentThreadId: null,
              source,
              status: { type: "idle" },
            },
          });
        case "thread/turns/list":
          return Promise.resolve({ data: [{ id: "turn-1", status: "completed" }] });
        case "thread/items/list":
          return Promise.resolve({
            data: [
              { item: { id: "item-1", questions: null, type: "agentMessage" }, turnId: "turn-1" },
            ],
          });
        case "thread/queue/list":
          return Promise.resolve({ data: [] });
        case "thread/queue/add":
          return Promise.resolve().then(() => add(params));
        default:
          return Promise.reject(new Error(`unexpected ${method}`));
      }
    },
    close() {},
  };
  return {
    adds: () =>
      calls.filter((call) => call.method === "thread/queue/add").map((call) => call.params),
    calls,
    client,
  };
}

/** Run `body` on the store of `layout`, opened with the test context, and close it after. */
export function withStore<T>(layout: Layout, body: (store: Store) => T): T {
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    return body(store);
  } finally {
    store.close();
  }
}
