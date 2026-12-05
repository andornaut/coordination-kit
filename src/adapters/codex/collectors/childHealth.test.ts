import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import { clockAt, TEST_CLOCK } from "../../../core/testFixtures.ts";
import { NativeTimeout, type RpcClient } from "../rpc.ts";
import { workerHealth, type WorkerProgress, workerProgress } from "./childHealth.ts";

type Row = Record<string, unknown>;
type Call = [string, Row];
type Health = {
  budget: Row;
  children: Row[];
  complete: boolean;
  counts: Row;
  diagnostics: string[];
  inventories: Record<string, Row>;
  next_child_after?: string;
  previously_listed?: string[];
  previously_observed?: WorkerProgress["observations"];
  progress?: WorkerProgress;
  schema_status: string;
  status: string;
  unvisited_child_ids?: string[];
};

function uuid(group: string, n: number): string {
  return `00000000-0000-0000-${group}-${String(n).padStart(12, "0")}`;
}

const P = uuid("0000", 1);
const C = uuid("0000", 2);
const T = uuid("0000", 3);
const N = uuid("0000", 4);
const PRIVATE = "PRIVATE_NATIVE_BODY";
const SOURCE_KINDS = '["subAgentThreadSpawn"]';
/** Every typed native failure code and the classification it reports. */
const ERROR_CLASSES: Readonly<Record<string, string>> = {
  contextWindowExceeded: "context_exhaustion",
  flexUnavailable: "flex_capacity",
  modelNotFound: "model_unavailable",
  policyCapacityUnavailable: "model_capacity",
  rateLimitExceeded: "rate_limit",
  serverOverloaded: "server_capacity",
  sessionBudgetExceeded: "session_budget_exhaustion",
  usageLimitExceeded: "usage_limit",
};
/** The call budget shared by every parent. */
const MAX_CALLS = 256;

function row(child = C, parent = P): Row {
  return {
    id: child,
    parentThreadId: parent,
    source: { subAgent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } },
    status: { type: "idle" },
    updatedAt: 1,
    preview: PRIVATE,
    name: PRIVATE,
    path: PRIVATE,
  };
}

function turn(status = "failed", code: unknown = "contextWindowExceeded", identifier = T): Row {
  return {
    id: identifier,
    status,
    items: [{ text: PRIVATE }],
    error: { codexErrorInfo: code, message: PRIVATE, additionalDetails: PRIVATE },
  };
}

class Native implements RpcClient {
  calls: Call[] = [];
  child: Row = row();
  turn: Row = turn();
  listPages: { active: Row[]; archived: Row[] } = {
    active: [{ data: [this.child], nextCursor: null }],
    archived: [{ data: [], nextCursor: null }],
  };
  failure: string | null = null;
  readCount = 0;
  turnCount = 0;
  freshChild: Row | null = null;
  freshTurn: Row | null = null;
  deadline?: number;

  async call(method: string, params: unknown): Promise<unknown> {
    const request = params as Row;
    this.calls.push([method, structuredClone(request)]);
    if (this.failure === method) {
      throw new Error(PRIVATE);
    }
    if (method === "thread/list") {
      if (request.parentThreadId !== P || json(request.sourceKinds) !== SOURCE_KINDS) {
        throw new Error("unexpected inventory request");
      }
      const pages = request.archived ? this.listPages.archived : this.listPages.active;
      const page = pages["cursor" in request ? Number(request.cursor) : 0];
      if (page === undefined) {
        throw new Error("page out of range");
      }
      return structuredClone(page);
    }
    if (request.threadId !== C) {
      throw new Error("unexpected child");
    }
    if (method === "thread/read") {
      if (request.includeTurns !== false) {
        throw new Error("turns requested");
      }
      this.readCount += 1;
      return { thread: structuredClone(this.freshChild ?? this.child) };
    }
    if (method === "thread/turns/list") {
      if (
        request.itemsView !== "notLoaded" ||
        request.sortDirection !== "desc" ||
        request.limit !== 1
      ) {
        throw new Error("unexpected turn request");
      }
      this.turnCount += 1;
      const latest = this.turnCount > 1 && this.freshTurn !== null ? this.freshTurn : this.turn;
      return { data: [structuredClone(latest)], nextCursor: "older-private-cursor" };
    }
    throw new Error(method);
  }

  close(): void {
    // No transport.
  }
}

class ScopedNative implements RpcClient {
  readonly archivedChildren: Record<string, string[]> = {};
  readonly calls: Call[] = [];
  readonly children: Record<string, string[]> = {};
  readonly parents: string[];
  readonly rows: Record<string, Row> = {};
  readonly turns: Record<string, Row> = {};

  /** `sizes[i]` children for parent i; every child of a parent index in `failing` failed. */
  constructor(sizes: number[], failing: ReadonlySet<number> = new Set()) {
    this.parents = sizes.map((_, n) => uuid("0001", n));
    sizes.forEach((size, i) => {
      const parent = this.parents[i] ?? "";
      const children = Array.from({ length: size }, (_, n) => uuid("0002", i * 1000 + n));
      this.children[parent] = children;
      children.forEach((child, n) => {
        this.rows[child] = row(child, parent);
        const failed = failing.has(i);
        this.turns[child] = turn(
          failed ? "failed" : "completed",
          failed ? "serverOverloaded" : null,
          uuid("0003", i * 1000 + n),
        );
      });
    });
  }

  async call(method: string, params: unknown): Promise<unknown> {
    const request = params as Row;
    this.calls.push([method, structuredClone(request)]);
    if (method === "thread/list") {
      const parent = request.parentThreadId as string;
      const listed = this.children[parent];
      if (listed === undefined || json(request.sourceKinds) !== SOURCE_KINDS) {
        throw new Error("unexpected inventory request");
      }
      const children = request.archived ? (this.archivedChildren[parent] ?? []) : listed;
      const start = Number(request.cursor ?? 0);
      const end = start + (request.limit as number);
      return {
        data: children.slice(start, end).map((child) => structuredClone(this.rows[child])),
        nextCursor: end < children.length ? String(end) : null,
      };
    }
    const child = request.threadId as string;
    const known = this.rows[child];
    if (known === undefined) {
      throw new Error("unknown child");
    }
    if (method === "thread/read") {
      if (request.includeTurns !== false) {
        throw new Error("turns requested");
      }
      return { thread: structuredClone(known) };
    }
    const expected = { itemsView: "notLoaded", limit: 1, sortDirection: "desc", threadId: child };
    if (method !== "thread/turns/list" || JSON.stringify(request) !== JSON.stringify(expected)) {
      throw new Error("unexpected turn request");
    }
    return { data: [structuredClone(this.turns[child])], nextCursor: "privateOlderHistory" };
  }

  close(): void {
    // No transport.
  }
}

async function collect(
  client: RpcClient,
  parents: readonly string[],
  cursors?: Readonly<Record<string, string>>,
): Promise<Record<string, Health>> {
  return (await workerHealth(TEST_CLOCK, client, parents, cursors)) as Record<string, Health>;
}

async function snapshot(native: RpcClient = new Native()): Promise<Health> {
  const result = (await collect(native, [P]))[P];
  if (result === undefined) {
    throw new Error("parent missing");
  }
  return result;
}

async function firstChild(native: RpcClient): Promise<Row> {
  const child = (await snapshot(native)).children[0];
  if (child === undefined) {
    throw new Error("child missing");
  }
  return child;
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

describe("workerHealth", () => {
  it("stamps each parent's observation with the clock it is given", async () => {
    const at = (await workerHealth(clockAt("2026-01-02T03:04:05Z"), new Native(), [P]))[P];
    expect(at).toMatchObject({ observed_at: "2026-01-02T03:04:05+00:00" });
  });

  it("classifies every typed failure code and discards private fields", async () => {
    for (const [code, classification] of Object.entries(ERROR_CLASSES)) {
      const native = new Native();
      native.turn = turn("failed", code);
      // eslint-disable-next-line no-await-in-loop
      const result = await snapshot(native);
      const child = result.children[0];
      expect(result.complete, code).toBe(true);
      expect(child?.requires_parent_action, code).toBe(true);
      expect(child?.lineage_verified, code).toBe(true);
      expect(child?.classification, code).toBe(classification);
      expect(child?.error_code, code).toBe(code);
      expect(child?.turn_id, code).toBe(T);
      expect(json(result), code).not.toContain(PRIVATE);
      expect(json(result), code).not.toContain("older-private-cursor");
      expect(native.calls, code).toHaveLength(5);
    }
  });

  it("treats waiting, retrying and long busy threads as nonterminal", async () => {
    await Promise.all(
      [[], ["waitingOnApproval"], ["waitingOnUserInput"]].map(async (flags) => {
        const native = new Native();
        native.child.status = { type: "active", activeFlags: flags };
        const child = await firstChild(native);
        expect(child.requires_parent_action).toBe(false);
        expect(child.thread_status).toBe("active");
      }),
    );
  });

  it("lets a newer success or resumed work supersede a failure", async () => {
    await Promise.all(
      ["completed", "inProgress", "interrupted"].map(async (status) => {
        const native = new Native();
        native.turn = turn(status);
        expect((await firstChild(native)).requires_parent_action).toBe(false);
      }),
    );
    const resumed = new Native();
    resumed.freshTurn = turn("completed", "contextWindowExceeded", N);
    const result = await snapshot(resumed);
    expect(result.status).toBe("partial");
    expect(result.children[0]?.requires_parent_action).toBe(false);
    const updated = new Native();
    updated.freshChild = { ...row(), updatedAt: 2 };
    expect((await firstChild(updated)).requires_parent_action).toBe(false);
  });

  it("never reads a child whose listed lineage is invalid", async () => {
    const changes: Row[] = [
      { parentThreadId: N },
      { parentThreadId: null },
      { source: { subAgent: { thread_spawn: { parent_thread_id: N } } } },
      { id: PRIVATE },
    ];
    await Promise.all(
      changes.map(async (change) => {
        const native = new Native();
        native.listPages.active = [{ data: [{ ...row(), ...change }], nextCursor: null }];
        const result = await snapshot(native);
        expect(result.complete).toBe(false);
        expect(result.children).toEqual([]);
        expect(native.calls).toHaveLength(2);
      }),
    );
    const native = new Native();
    native.freshChild = row(C, N);
    expect((await firstChild(native)).lineage_verified).toBe(false);
  });

  it("paginates active and archived inventories and deduplicates children", async () => {
    const native = new Native();
    native.listPages.active = [
      { data: [], nextCursor: "1" },
      { data: [row()], nextCursor: null },
    ];
    native.listPages.archived = [{ data: [row()], nextCursor: null }];
    const result = await snapshot(native);
    expect(result.complete).toBe(true);
    expect(result.children).toHaveLength(1);
    expect(result.inventories.active?.pages).toBe(2);
  });

  it("does not store an archive census when a later active page contradicts its metadata", async () => {
    const native = new Native();
    native.listPages.active = [
      { data: [], nextCursor: "1" },
      { data: [{ ...row(), updatedAt: 2 }], nextCursor: null },
    ];
    native.listPages.archived = [{ data: [row()], nextCursor: null }];
    const result = await snapshot(native);
    expect(result.progress?.archived).toBeUndefined();
    expect(result.progress?.observations).toEqual([]);
    expect(result.children[0]?.complete).toBe(false);
    expect(result.diagnostics).toContain("inventory_observation_changed");
  });

  it("never searches older history for a failure behind a partial latest turn", async () => {
    const native = new Native();
    native.turn = { id: T, status: PRIVATE };
    const result = await snapshot(native);
    expect(result.children[0]?.requires_parent_action).toBe(false);
    expect(result.diagnostics).toContain("turn_schema_unavailable");
    expect(json(result)).not.toContain(PRIVATE);
  });

  it("reports unavailable reads and schema explicitly and privately", async () => {
    await Promise.all(
      ["thread/list", "thread/read", "thread/turns/list"].map(async (method) => {
        const native = new Native();
        native.failure = method;
        const result = await snapshot(native);
        expect(result.complete).toBe(false);
        expect(json(result)).not.toContain(PRIVATE);
        expect(result.children.some((child) => child.requires_parent_action)).toBe(false);
      }),
    );
    const native = new Native();
    native.listPages.active = [{ data: PRIVATE }];
    expect((await snapshot(native)).schema_status).toBe("unknown");
  });

  it("bounds a repeated cursor and an oversized page", async () => {
    const repeated = new Native();
    repeated.listPages.active = [
      { data: [row()], nextCursor: "1" },
      { data: [row()], nextCursor: "1" },
    ];
    const paged = await snapshot(repeated);
    expect(paged.diagnostics).toContain("pagination_invalid");
    expect(paged.inventories.active?.pages).toBe(2);
    const oversized = new Native();
    oversized.listPages.active = [
      { data: Array.from({ length: 51 }, () => row()), nextCursor: null },
    ];
    const bounded = await snapshot(oversized);
    expect(bounded.complete).toBe(false);
    expect(bounded.diagnostics).toContain("page_bound_exceeded");
  });

  it("excludes a child listed with conflicting lineage", async () => {
    const native = new Native();
    native.listPages.archived = [{ data: [row(C, N)], nextCursor: null }];
    const result = await snapshot(native);
    expect(result.children).toEqual([]);
    expect(result.complete).toBe(false);
  });

  it("reports an empty or overfull latest turn page explicitly", async () => {
    const cases: [Row[], string | null][] = [
      [[], null],
      [[], "private"],
      [[turn(), turn()], null],
    ];
    await Promise.all(
      cases.map(async ([data, cursor]) => {
        const native = new Native();
        const original = native.call.bind(native);
        native.call = async (method, params) =>
          method === "thread/turns/list" ? { data, nextCursor: cursor } : original(method, params);
        const child = await firstChild(native);
        expect(child.requires_parent_action).toBe(false);
        expect(child.complete).toBe(data.length === 0 && cursor === null);
      }),
    );
  });

  it("stops calls at a shared deadline and keeps every parent result", async () => {
    const native = new Native();
    native.deadline = performance.now() - 1000;
    const results = await collect(native, [P, N]);
    expect(native.calls).toEqual([]);
    for (const result of Object.values(results)) {
      expect(result.status).toBe("unavailable");
      expect(result.complete).toBe(false);
      expect(result.diagnostics).toContain("native_deadline_exhausted");
      expect(result.budget.calls_used).toBe(0);
    }
  });

  it("marks each timed-out stream without exhausting the shared budget", async () => {
    let calls = 0;
    const native: RpcClient = {
      call: async () => {
        calls += 1;
        throw new NativeTimeout(PRIVATE);
      },
      close: () => undefined,
    };
    const results = await collect(native, [P, N]);
    expect(calls).toBe(4);
    for (const result of Object.values(results)) {
      expect(result.diagnostics).toContain("native_timeout");
      expect(result.budget.exhausted).toBe(false);
      expect(json(result)).not.toContain(PRIVATE);
    }
  });

  it("keeps half the calls for newest turns when inventory continues paging", async () => {
    const native = new ScopedNative(Array<number>(14).fill(500));
    const results = await collect(native, native.parents);
    expect(native.calls.filter(([method]) => method === "thread/list")).toHaveLength(128);
    expect(native.calls.filter(([method]) => method === "thread/turns/list")).toHaveLength(128);
    for (const parent of native.parents) {
      expect(results[parent]?.counts.observed).toBeGreaterThan(0);
      expect(results[parent]?.inventories.active).toMatchObject({
        complete: false,
        diagnostics: ["inventory_budget_exhausted"],
        status: "partial",
      });
    }
  });

  it("stops paging in time to observe children from every parent", async () => {
    const native = new ScopedNative([500, 500, 500, 500]);
    let now = 0;
    let firstTurnAt: number | undefined;
    const monotonic = vi.spyOn(performance, "now").mockImplementation(() => now);
    const client = {
      call: async (method: string, params: unknown, cutoff?: number) => {
        if (method === "thread/list") {
          if (now + 190 >= cutoff!) {
            now = cutoff!;
            throw new NativeTimeout("response");
          }
          now += 190;
        } else {
          firstTurnAt ??= now;
          now += 1;
        }
        return native.call(method, params);
      },
      close: () => undefined,
      deadline: 8000,
    };
    try {
      const results = await collect(client, native.parents);
      expect(firstTurnAt).toBe(6000);
      expect(now).toBeLessThan(client.deadline);
      for (const parent of native.parents) {
        expect(results[parent]?.counts.observed).toBeGreaterThan(0);
      }
    } finally {
      monotonic.mockRestore();
    }
  });

  it("lists every parent inventory before any child read and honours the call cap", async () => {
    const calls: Call[] = [];
    const many: RpcClient = {
      call: async (method, params) => {
        const request = params as Row;
        calls.push([method, request]);
        if (method === "thread/list") {
          const parent = request.parentThreadId as string;
          return { data: request.archived ? [] : [row(C, parent)] };
        }
        throw new Error(PRIVATE);
      },
      close: () => undefined,
    };
    const results = await collect(many, [P, N]);
    expect(calls.slice(0, 4).map(([method]) => method)).toEqual(Array(4).fill("thread/list"));
    expect(Object.values(results).some((result) => result.complete)).toBe(false);
    // 100 parents with one child each take 200 inventory calls, then one turn read per child.
    // Parent 55's failed child takes the last call, so its confirming reread is never made.
    const native = new ScopedNative(Array<number>(100).fill(1), new Set([55]));
    const capped = await collect(native, native.parents);
    expect(native.calls).toHaveLength(MAX_CALLS);
    const result = capped[native.parents[55]!]!;
    const child = result.children[0];
    expect(child?.lineage_verified).toBe(true);
    expect(child?.status).toBe("partial");
    expect(child?.requires_parent_action).toBe(false);
    expect(result.diagnostics).toContain("native_call_budget_exhausted");
    expect(result.budget.max_calls).toBe(MAX_CALLS);
    expect(result.counts).toEqual({ discovered: 1, observed: 1, validated: 0, omitted: 0 });
  });

  it("never alerts when the deadline expires during a call", async () => {
    const native = new Native();
    native.deadline = performance.now() + 100_000;
    const original = native.call.bind(native);
    native.call = async (method, params) => {
      const response = await original(method, params);
      if (method === "thread/read") {
        native.deadline = performance.now() - 1000;
      }
      return response;
    };
    const result = await snapshot(native);
    expect(native.calls).toHaveLength(4);
    expect(result.diagnostics).toContain("native_deadline_exhausted");
    expect(result.children[0]?.requires_parent_action).toBe(false);
  });

  it("clears earlier typed metadata on an unknown recent error", async () => {
    const native = new Native();
    native.turn = turn("failed", "unknownFutureCode");
    const unknown = await firstChild(native);
    expect(unknown.error_code).toBeNull();
    expect(unknown.requires_parent_action).toBe(false);
    const changed = new Native();
    changed.freshTurn = turn("failed", "unknownFutureCode", N);
    const child = await firstChild(changed);
    expect(child.requires_parent_action).toBe(false);
    expect(child.status).toBe("partial");
    expect(child.error_code).toBeNull();
    expect(child.turn_id).toBe(N);
  });

  it("observes children round-robin under the call bound", async () => {
    // Three parents with 100 children each take nine inventory calls (two active pages and one
    // archived page each), leaving 247 turn reads: 83 for the first parent and 82 for the others.
    const native = new ScopedNative([100, 100, 100]);
    const results = await collect(native, native.parents);
    const rounds = Array.from({ length: 100 }, (_, n) =>
      native.parents.map((parent) => native.children[parent]?.[n]),
    ).flat();
    expect(native.calls).toHaveLength(MAX_CALLS);
    expect(native.calls.slice(9).map(([, params]) => params.threadId)).toEqual(
      rounds.slice(0, MAX_CALLS - 9),
    );
    native.parents.forEach((parent, n) => {
      const observed = n === 0 ? 83 : 82;
      expect(results[parent]?.counts).toEqual({
        discovered: 100,
        observed,
        validated: 0,
        omitted: 100 - observed,
      });
      expect(results[parent]?.complete).toBe(false);
    });
  });

  it("rotates rediscovered children past the visit cap and wraps on the next slot", async () => {
    const native = new ScopedNative([140]);
    const parent = native.parents[0]!;
    const ids = native.children[parent]!;
    const first = (await collect(native, [parent]))[parent]!;
    const second = (await collect(native, [parent], { [parent]: first.next_child_after! }))[
      parent
    ]!;

    expect(first.children.map((row) => row.child_id)).toEqual(ids.slice(0, 100));
    expect(first.unvisited_child_ids).toEqual(ids.slice(100));
    expect(first.next_child_after).toBe(ids[99]);
    expect(second.children.map((row) => row.child_id)).toEqual([
      ...ids.slice(100),
      ...ids.slice(0, 60),
    ]);
    expect(second.next_child_after).toBe(ids[59]);
    expect(second.counts).toEqual({ discovered: 140, observed: 100, omitted: 40, validated: 0 });
  });

  it("advances only from attempted turns and uses absent cursors only for ordering", async () => {
    const native = new ScopedNative([8]);
    const parent = native.parents[0]!;
    const ids = native.children[parent]!;
    const anchor = ids[2]!;
    // Inventory no longer contains the anchor. It can still order the current IDs.
    native.children[parent] = ids.filter((id) => id !== anchor);
    const blocked = (
      await collect(Object.assign(native, { maxCalls: 2 }), [parent], {
        [parent]: anchor,
      })
    )[parent]!;
    const partial = (
      await collect(Object.assign(native, { maxCalls: 3 }), [parent], {
        [parent]: anchor,
      })
    )[parent]!;

    expect(blocked.counts.observed).toBe(0);
    expect(blocked.next_child_after).toBeUndefined();
    expect(partial.children.at(-1)?.child_id).toBe(ids[1]);
    expect(partial.next_child_after).toBe(ids[3]);
    expect(
      native.calls
        .filter(([method]) => method === "thread/turns/list")
        .map(([, params]) => params.threadId),
    ).toEqual([ids[3]]);
  });

  it("covers a 14-parent census across bounded reviews without redoing a recent archive pass", async () => {
    const sizes = [30, 12, 37, 14, 9, 48, 73, 15, 17, 35, 26, 52, 40, 28];
    const native = Object.assign(new ScopedNative(sizes), { maxCalls: 96 });
    const total = new Map<string, Set<string>>();
    for (const parent of native.parents) {
      const rows = native.children[parent]!;
      native.archivedChildren[parent] = rows.slice(5);
      native.children[parent] = rows.slice(0, 5);
      total.set(parent, new Set());
    }
    let cursors: Record<string, string> = {};
    let progress: Record<string, WorkerProgress> = {};
    for (let slot = 0; slot < 15; slot += 1) {
      const before = native.calls.length;
      const at = new Date(Date.UTC(2026, 11, 5, slot)).toISOString();
      // eslint-disable-next-line no-await-in-loop
      const result = (await workerHealth(
        clockAt(at),
        native,
        native.parents,
        cursors,
        progress,
      )) as Record<string, Health>;
      const calls = native.calls.slice(before);
      expect(calls.length).toBeLessThanOrEqual(96);
      if (slot % 4 !== 0) {
        expect(
          calls.filter(([method, params]) => method === "thread/list" && params.archived),
        ).toHaveLength(0);
      }
      for (const parent of native.parents) {
        const health = result[parent]!;
        const observed = health.children.filter((child) => child.complete === true);
        expect(observed.length).toBeGreaterThan(0);
        expect(health.progress?.parentNativeId).toBe(parent);
        for (const child of observed) {
          expect(child.parent_id).toBe(parent);
          expect(child.lineage_verified).toBe(true);
          total.get(parent)!.add(child.child_id as string);
        }
        for (const child of health.previously_observed ?? []) {
          expect(observed.some((entry) => entry.child_id === child.childId)).toBe(false);
        }
      }
      cursors = Object.fromEntries(
        Object.entries(result).flatMap(([id, row]) =>
          row.next_child_after === undefined ? [] : [[id, row.next_child_after]],
        ),
      );
      progress = Object.fromEntries(Object.entries(result).map(([id, row]) => [id, row.progress!]));
    }
    expect(native.parents.map((parent) => total.get(parent)!.size)).toEqual(sizes);
  });

  it("resumes a bounded archive cursor and restarts a rejected continuation", async () => {
    const native = Object.assign(new ScopedNative([120]), { maxCalls: 3 });
    const parent = native.parents[0]!;
    native.archivedChildren[parent] = native.children[parent]!;
    native.children[parent] = [];
    const first = (await collect(native, [parent]))[parent]!;
    expect(first.progress?.archived).toMatchObject({ complete: false, cursor: "50" });
    expect(first.progress?.archived?.children).toHaveLength(50);

    const second = (
      await workerHealth(
        clockAt("2026-11-25T13:00:00Z"),
        native,
        [parent],
        {},
        { [parent]: first.progress! },
      )
    )[parent] as Health;
    expect(second.progress?.archived).toMatchObject({ complete: false, cursor: "100" });
    expect(second.progress?.archived?.children).toHaveLength(100);
    expect(second.previously_listed).toHaveLength(50);
    expect(second.inventories.archived?.complete).toBe(false);

    native.maxCalls = 8;
    const callsBefore = native.calls.length;
    const original = native.call.bind(native);
    native.call = async (method, params) => {
      const request = params as Row;
      if (method === "thread/list" && request.cursor === "100") {
        throw new Error("expired cursor");
      }
      return original(method, params);
    };
    const restarted = (
      await workerHealth(
        clockAt("2026-11-25T14:00:00Z"),
        native,
        [parent],
        {},
        { [parent]: second.progress! },
      )
    )[parent] as Health;
    expect(
      native.calls
        .slice(callsBefore)
        .some(
          ([method, params]) =>
            method === "thread/list" && params.archived === true && params.cursor === undefined,
        ),
    ).toBe(true);
    expect(restarted.progress?.archived?.at).toBe("2026-11-25T14:00:00+00:00");
  });

  it("requires fresh lineage before reading a stale archive child and strips foreign progress", async () => {
    const native = new ScopedNative([1]);
    const parent = native.parents[0]!;
    const child = native.children[parent]![0]!;
    native.archivedChildren[parent] = [child];
    native.children[parent] = [];
    const first = (await collect(native, [parent]))[parent]!;
    const original = first.progress!;
    expect(workerProgress(original, N)).toBeUndefined();
    expect(
      workerProgress(
        {
          ...original,
          archived: { ...original.archived, complete: false, cursor: " private value " },
        },
        parent,
      )?.archived,
    ).toBeUndefined();

    native.rows[child] = row(child, N);
    const before = native.calls.length;
    const second = (
      await workerHealth(
        TEST_CLOCK,
        native,
        [parent],
        {},
        { [parent]: { ...original, observations: [] } },
      )
    )[parent] as Health;
    expect(native.calls.slice(before).map(([method]) => method)).toEqual([
      "thread/list",
      "thread/read",
    ]);
    expect(second.children[0]).toMatchObject({
      child_id: child,
      complete: false,
      diagnostics: ["thread_lineage_or_schema_unavailable"],
      lineage_verified: false,
      requires_parent_action: false,
    });
    expect(second.progress?.archived?.children).toEqual([]);
  });

  it("never validates a failure from invalid inventory metadata", async () => {
    const cases: [string, unknown][] = [
      ["updatedAt", null],
      ["updatedAt", true],
      ["status", { type: "future" }],
    ];
    await Promise.all(
      cases.map(async ([key, value]) => {
        const native = new Native();
        native.child[key] = value;
        const result = await snapshot(native);
        expect(native.calls).toHaveLength(2);
        expect(result.counts).toEqual({ discovered: 1, observed: 0, validated: 0, omitted: 1 });
        expect(result.complete).toBe(false);
        expect(result.diagnostics).toContain("thread_schema_unavailable");
      }),
    );
  });
});
