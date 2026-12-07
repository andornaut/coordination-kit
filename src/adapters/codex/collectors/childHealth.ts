// Bounded read-only child failure evidence for explicitly scoped parents, and
// the review's worker_health wrapper. This module performs no delivery,
// persistence, scheduling or lifecycle mutation.
import { performance } from "node:perf_hooks";

import type { Clock } from "../../../core/clock.ts";
import { isRecord, sameJson } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { NativeTimeout, type RpcClient } from "../rpc.ts";
import {
  ARCHIVE_FRESH_MS,
  archiveCursor,
  MAX_ARCHIVE_CHILDREN,
  MAX_OBSERVATIONS,
  OBSERVATION_FRESH_MS,
  recent,
  THREAD_STATUSES,
  type WorkerObservation,
  type WorkerProgress,
  workerProgress,
  type WorkerProgressChild,
} from "./childHealthProgress.ts";

export { type WorkerProgress, workerProgress } from "./childHealthProgress.ts";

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
const TURN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "inProgress",
  "interrupted",
]);
const HEALTH_STATUSES: readonly unknown[] = ["complete", "partial", "unavailable"];
const PAGE_SIZE = 50;
const MAX_PAGES = 10;
const MAX_CHILDREN = 100;
const MAX_CALLS = 256;
// The shared connection handles one response at a time. Bound each worker request so
// one slow parent cannot use the worker phase's remaining time.
const REQUEST_MS = 200;

type Metadata = { status: { type: string }; updatedAt: number };

type Turn = { error_code: string | null; id: string; status: string };

type BudgetMetadata = {
  calls_used: number;
  exhausted: boolean;
  max_calls: number;
  reason_code: string | null;
};

type Inventory = { complete: boolean; diagnostics: string[]; pages: number; status: string };

type ChildHealth = {
  child_id: string;
  classification: string;
  complete: boolean;
  diagnostics: string[];
  error_code: string | null;
  lineage_verified: boolean;
  observed_at: string;
  parent_id: string;
  provenance: string;
  requires_parent_action: boolean;
  status: string;
  thread_status: string | null;
  turn_id: string | null;
  turn_status: string | null;
};

type ParentHealth = {
  budget?: BudgetMetadata;
  children: ChildHealth[];
  complete: boolean;
  counts: { discovered: number; observed: number; omitted: number; validated: number };
  diagnostics: string[];
  inventories: Record<string, Inventory>;
  live_children?: string[];
  next_child_after?: string;
  observed_at: string;
  previously_listed?: string[];
  previously_observed?: WorkerObservation[];
  progress?: WorkerProgress;
  provenance: string;
  schema_status: string;
  status: string;
  unvisited_child_ids?: string[];
};

type ParentState = {
  activeChildren: Set<string>;
  archive: ArchiveRound;
  children: Map<string, Metadata | null>;
  health: ParentHealth;
  observations: Map<string, WorkerObservation>;
  parent: string;
  rejected: Set<string>;
};
type ArchiveRound = {
  at: string;
  children: Map<string, Metadata>;
  complete: boolean;
  cursor: string | null;
  reusable: boolean;
};

type Stream = {
  archived: boolean;
  cursor: string | null;
  cursors: Set<string>;
  inventory: Inventory;
  state: ParentState;
};

class BudgetExhausted extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "BudgetExhausted";
    this.reason = reason;
  }
}

/**
 * One call budget shared by every parent, plus the client's optional `deadline` (a
 * performance.now() value, as connectControl takes) that the caller has already reserved.
 */
class Budget {
  readonly client: RpcClient & {
    readonly deadline?: number;
    readonly maxCalls?: number;
    readonly callsUsed?: number;
  };
  readonly maxCalls: number;
  callsUsed = 0;
  reason: string | null = null;

  constructor(client: Budget["client"]) {
    this.client = client;
    this.maxCalls = Math.min(MAX_CALLS, client.maxCalls ?? MAX_CALLS);
  }

  get deadline(): number {
    const { deadline } = this.client;
    return typeof deadline === "number" && Number.isFinite(deadline) ? deadline : Infinity;
  }

  /** The outer phase can refuse a call after our local check. Count only admitted requests. */
  get requestsStarted(): number {
    return this.client.callsUsed ?? this.callsUsed;
  }

  check(): void {
    if (performance.now() >= this.deadline) {
      this.reason = "native_deadline_exhausted";
    }
    if (this.reason === null && this.callsUsed >= this.maxCalls) {
      this.reason = "native_call_budget_exhausted";
    }
    if (this.reason !== null) {
      throw new BudgetExhausted(this.reason);
    }
  }

  async call(
    method: string,
    params: Record<string, unknown>,
    cutoff = this.deadline,
  ): Promise<unknown> {
    this.check();
    this.callsUsed += 1;
    try {
      const deadline = Math.min(cutoff, performance.now() + REQUEST_MS);
      return await this.client.call(method, params, deadline);
    } catch (error) {
      if (error instanceof NativeTimeout) {
        throw new BudgetExhausted("native_timeout");
      }
      // A failure that arrives after the deadline reports the exhausted budget instead.
      this.check();
      throw error;
    }
  }

  metadata(): BudgetMetadata {
    return {
      calls_used: this.callsUsed,
      exhausted: this.reason !== null,
      max_calls: this.maxCalls,
      reason_code: this.reason,
    };
  }
}

/**
 * Python `value in set`: a dict or list value raises TypeError (unhashable), which the callers
 * report as an unavailable read.
 */
function member(values: ReadonlySet<string>, value: unknown): value is string {
  if (typeof value === "object" && value !== null) {
    throw new TypeError("unhashable type");
  }
  return typeof value === "string" && values.has(value);
}

/** datetime.isoformat() of a UTC instant, at the millisecond precision Date carries. */
function isoformat(date: Date): string {
  const seconds = date.toISOString().slice(0, 19);
  const milliseconds = date.getUTCMilliseconds();
  if (milliseconds === 0) {
    return `${seconds}+00:00`;
  }
  return `${seconds}.${String(milliseconds * 1000).padStart(6, "0")}+00:00`;
}

function uniqueSorted(codes: readonly string[]): string[] {
  return [...new Set(codes)].sort();
}

/**
 * A native thread row is a child of `parent` when its `parentThreadId` names the parent and any
 * sub-agent spawn source names the same parent.
 */
export function lineage(parent: string, row: unknown): row is Record<string, unknown> {
  if (!isRecord(row) || row.parentThreadId !== parent) {
    return false;
  }
  const { source } = row;
  if (isRecord(source) && Object.hasOwn(source, "subAgent")) {
    const subagent = source.subAgent;
    if (!isRecord(subagent) || !Object.hasOwn(subagent, "thread_spawn")) {
      return false;
    }
    const spawn = subagent.thread_spawn;
    if (!isRecord(spawn) || spawn.parent_thread_id !== parent) {
      return false;
    }
  }
  return true;
}

function statusOf(row: Record<string, unknown>): string | null {
  const { status } = row;
  const type = isRecord(status) ? status.type : undefined;
  return member(THREAD_STATUSES, type) ? type : null;
}

function metadataOf(row: Record<string, unknown>): Metadata | null {
  const status = statusOf(row);
  const stamp = row.updatedAt;
  if (status === null || typeof stamp !== "number" || !Number.isSafeInteger(stamp)) {
    return null;
  }
  return { status: { type: status }, updatedAt: stamp };
}

async function readThread(budget: Budget, parent: string, child: string): Promise<Metadata | null> {
  const response = await budget.call("thread/read", { includeTurns: false, threadId: child });
  const row = isRecord(response) ? response.thread : null;
  if (!isRecord(row) || row.id !== child || !lineage(parent, row)) {
    return null;
  }
  return metadataOf(row);
}

/** The newest turn: [turn, null], [null, null] for an empty history, or [null, diagnostic]. */
async function latestTurn(budget: Budget, child: string): Promise<[Turn | null, string | null]> {
  const response = await budget.call("thread/turns/list", {
    itemsView: "notLoaded",
    limit: 1,
    sortDirection: "desc",
    threadId: child,
  });
  if (!isRecord(response) || !Array.isArray(response.data)) {
    return [null, "turn_schema_unavailable"];
  }
  const turns: unknown[] = response.data;
  if (turns.length > 1) {
    return [null, "turn_bound_exceeded"];
  }
  if (turns.length === 0) {
    return [null, response.nextCursor == null ? null : "latest_turn_unavailable"];
  }
  const [turn] = turns;
  if (!isRecord(turn) || !isCanonicalUuid(turn.id) || !member(TURN_STATUSES, turn.status)) {
    return [null, "turn_schema_unavailable"];
  }
  const { error } = turn;
  const code = isRecord(error) ? error.codexErrorInfo : null;
  const known = typeof code === "string" && Object.hasOwn(ERROR_CLASSES, code);
  return [{ error_code: known ? code : null, id: turn.id, status: turn.status }, null];
}

function childResult(
  observed: string,
  parent: string,
  child: string,
  lineageVerified: boolean,
): ChildHealth {
  return {
    child_id: child,
    classification: "unknown",
    complete: false,
    diagnostics: [],
    error_code: null,
    lineage_verified: lineageVerified,
    observed_at: observed,
    parent_id: parent,
    provenance: "native_protocol",
    requires_parent_action: false,
    status: "unavailable",
    thread_status: null,
    turn_id: null,
    turn_status: null,
  };
}

async function childHealth(
  budget: Budget,
  observed: string,
  parent: string,
  child: string,
  listed: Metadata | null,
  lineageVerified: boolean,
): Promise<[ChildHealth, boolean, Metadata | null]> {
  const result = childResult(observed, parent, child, lineageVerified);
  let row = listed;
  let observedTurn = false;
  try {
    if (!lineageVerified) {
      row = await readThread(budget, parent, child);
      if (row === null) {
        result.diagnostics.push("thread_lineage_or_schema_unavailable");
        return [result, false, null];
      }
      result.lineage_verified = true;
    }
    if (row === null) {
      result.diagnostics.push("thread_schema_unavailable");
      return [result, false, null];
    }
    result.thread_status = statusOf(row);
    const [turn, diagnostic] = await latestTurn(budget, child);
    if (diagnostic !== null) {
      result.diagnostics.push(diagnostic);
      return [result, false, row];
    }
    observedTurn = true;
    if (turn !== null) {
      result.turn_id = turn.id;
      result.turn_status = turn.status;
      result.error_code = turn.error_code;
    }
    // Noncandidates retain an observation, never a clearance or recovery claim.
    if (
      turn === null ||
      turn.status !== "failed" ||
      turn.error_code === null ||
      result.thread_status === "active"
    ) {
      result.status = "complete";
      result.complete = true;
      return [result, observedTurn, row];
    }
    // Only a typed failed candidate needs fresh lineage and resumption checks.
    const fresh = await readThread(budget, parent, child);
    const [latest, changed] = await latestTurn(budget, child);
    if (fresh === null) {
      result.lineage_verified = false;
    }
    if (!sameJson(fresh, row) || changed !== null || !sameJson(latest, turn)) {
      result.status = "partial";
      result.diagnostics = ["observation_changed"];
      result.error_code = null;
      if (fresh !== null) {
        result.thread_status = statusOf(fresh);
      }
      if (latest !== null) {
        result.turn_id = latest.id;
        result.turn_status = latest.status;
        result.error_code = latest.error_code;
      }
      return [result, observedTurn, fresh];
    }
    result.status = "complete";
    result.complete = true;
    result.classification = ERROR_CLASSES[turn.error_code] ?? "unknown";
    result.requires_parent_action = true;
  } catch (error) {
    result.status = observedTurn ? "partial" : "unavailable";
    result.diagnostics = [
      error instanceof BudgetExhausted ? error.reason : "native_read_unavailable",
    ];
  }
  return [result, observedTurn, row];
}

function requestPage(budget: Budget, stream: Stream, cutoff: number): Promise<unknown> {
  const params: Record<string, unknown> = {
    archived: stream.archived,
    limit: PAGE_SIZE,
    parentThreadId: stream.state.parent,
    sourceKinds: ["subAgentThreadSpawn"],
    useStateDbOnly: true,
  };
  if (stream.cursor !== null) {
    params.cursor = stream.cursor;
  }
  return budget.call("thread/list", params, cutoff);
}

/** Records one inventory page; true when the stream has a further page to request. */
function applyPage(stream: Stream, page: unknown): boolean {
  const { inventory, state } = stream;
  if (!isRecord(page) || !Array.isArray(page.data)) {
    inventory.diagnostics.push("inventory_schema_unavailable");
    return false;
  }
  inventory.pages += 1;
  const rows: unknown[] = page.data;
  if (rows.length > PAGE_SIZE) {
    inventory.diagnostics.push("page_bound_exceeded");
  }
  for (const row of rows.slice(0, PAGE_SIZE)) {
    const child = isRecord(row) ? row.id : null;
    if (!isCanonicalUuid(child) || child === state.parent || !lineage(state.parent, row)) {
      inventory.diagnostics.push("lineage_unverified");
      if (isCanonicalUuid(child)) {
        state.rejected.add(child);
      }
      continue;
    }
    const metadata = metadataOf(row);
    if (state.children.has(child) && !sameJson(state.children.get(child), metadata)) {
      inventory.diagnostics.push("inventory_observation_changed");
      state.children.set(child, null);
    } else {
      state.children.set(child, metadata);
    }
    if (!stream.archived && metadata !== null) {
      if (metadata.status.type === "active" || metadata.status.type === "idle") {
        state.activeChildren.add(child);
      }
    }
    if (stream.archived && metadata !== null) {
      const archive = state.archive.children;
      if (archive.has(child) || archive.size < MAX_ARCHIVE_CHILDREN) {
        archive.set(child, metadata);
      } else {
        inventory.diagnostics.push("archive_progress_bound_reached");
      }
    }
  }
  const cursor = page.nextCursor;
  if (cursor == null) {
    return false;
  }
  if (typeof cursor !== "string" || cursor === "" || stream.cursors.has(cursor)) {
    inventory.diagnostics.push("pagination_invalid");
    return false;
  }
  stream.cursors.add(cursor);
  stream.cursor = cursor;
  return true;
}

function archiveRound(prior: WorkerProgress | undefined, at: string, now: number): ArchiveRound {
  const archive = prior?.archived;
  if (
    archive === undefined ||
    !recent(archive.at, now, ARCHIVE_FRESH_MS) ||
    (!archive.complete && archive.cursor === undefined)
  ) {
    return { at, children: new Map(), complete: false, cursor: null, reusable: false };
  }
  return {
    at: archive.at,
    children: new Map(
      archive.children.map(({ childId, threadStatus, updatedAt }) => [
        childId,
        { status: { type: threadStatus }, updatedAt },
      ]),
    ),
    complete: archive.complete,
    cursor: archive.cursor ?? null,
    reusable: true,
  };
}

function finishArchivePage(stream: Stream, continuing: boolean): void {
  const { archive } = stream.state;
  if (stream.inventory.diagnostics.some((diagnostic) => diagnostic !== "prior_inventory_only")) {
    archive.reusable = false;
    return;
  }
  archive.complete = !continuing;
  archive.cursor = continuing ? stream.cursor : null;
  archive.reusable = !continuing || archiveCursor(archive.cursor);
}

function progressChild(child: string, metadata: Metadata): WorkerProgressChild {
  return { childId: child, threadStatus: metadata.status.type, updatedAt: metadata.updatedAt };
}

function finishProgress(state: ParentState): WorkerProgress {
  const { archive, observations, parent } = state;
  const chosen = [...observations.values()]
    .reverse()
    .sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt))
    .slice(0, MAX_OBSERVATIONS);
  return {
    ...(archive.reusable
      ? {
          archived: {
            at: archive.at,
            children: [...archive.children].map(([id, metadata]) => progressChild(id, metadata)),
            complete: archive.complete,
            ...(archive.cursor === null ? {} : { cursor: archive.cursor }),
          },
        }
      : {}),
    observations: chosen,
    parentNativeId: parent,
    schema: 1,
  };
}

/**
 * Safe worker health keyed by canonical exact parent UUID.
 *
 * Round-robin inventory pages cover active and archived direct children only. Validated inventory
 * metadata supplies each child's initial observation. One newest-turn read observes a child; only
 * typed failed candidates receive a fresh metadata read and newest-turn reread before becoming
 * actionable. Round-robin child visits start after the prior cursor in the current sorted
 * inventory and inspect at most 100 children per parent. Each inventory
 * stream reads at most 10 pages (50 rows/page), with at most 256 calls overall and the client's
 * optional deadline. Inventory yields calls and time to turn reads. A per-request timeout
 * affects that read alone while the shared bounds still admit other requests.
 *
 * Successful archived pages can be resumed or reused for four hours. An unchanged, inactive
 * child's successful turn observation is prior coverage for at most 24 hours, reported separately
 * from current health. A cached archive child needs fresh native lineage before any turn read.
 *
 * counts.discovered counts known current and explicitly prior archive IDs, excluding lineage
 * conflicts. counts.observed counts only successful current newest-turn reads, including empty
 * turns. counts.validated counts actionable matched candidates only. omitted = discovered -
 * observed. Completeness covers these bounded observations. The caller owns progress persistence
 * and slot/delivery dedup by parent_id, child_id, turn_id and error_code.
 */
async function collectChildHealth(
  clock: Clock,
  client: RpcClient,
  parents: readonly string[],
  cursors: Readonly<Record<string, string>>,
  progress: Readonly<Record<string, WorkerProgress>>,
): Promise<Record<string, Record<string, unknown>>> {
  if (!Array.isArray(parents) || !parents.every((parent) => isCanonicalUuid(parent))) {
    throw new Error("invalid_parent_scope");
  }
  const now = clock();
  const observed = isoformat(now);
  const budget = new Budget(client);
  const states: ParentState[] = [...new Set(parents)].map((parent) => {
    const prior = workerProgress(progress[parent], parent);
    return {
      activeChildren: new Set(),
      archive: archiveRound(prior, observed, now.getTime()),
      children: new Map(),
      health: {
        children: [],
        complete: true,
        counts: { discovered: 0, observed: 0, omitted: 0, validated: 0 },
        diagnostics: [],
        inventories: {},
        observed_at: observed,
        provenance: "native_protocol",
        schema_status: "available",
        status: "complete",
      },
      observations: new Map(
        (prior?.observations ?? [])
          .filter(({ observedAt }) => recent(observedAt, now.getTime(), OBSERVATION_FRESH_MS))
          .map((entry) => [entry.childId, entry]),
      ),
      parent,
      rejected: new Set(),
    };
  });
  const streams: Stream[] = [];
  for (const archived of [false, true]) {
    for (const state of states) {
      const inventory: Inventory = {
        complete: true,
        diagnostics: [],
        pages: 0,
        status: "complete",
      };
      state.health.inventories[archived ? "archived" : "active"] = inventory;
      if (archived && state.archive.reusable) {
        inventory.diagnostics.push("prior_inventory_only");
      }
      if (!archived || !state.archive.complete) {
        const cursor = archived ? state.archive.cursor : null;
        streams.push({
          archived,
          cursor,
          cursors: cursor === null ? new Set() : new Set([cursor]),
          inventory,
          state,
        });
      }
    }
  }
  // Prefer a first page for every stream to continuations. Keep the last quarter of
  // the phase and (where the first pages allow) half the calls for newest-turn reads.
  const started = performance.now();
  const inventoryCutoff = started + (budget.deadline - started) * 0.75;
  const inventoryCalls = Math.max(streams.length, Math.floor(budget.maxCalls / 2));
  for (let stream = streams.shift(); stream !== undefined; stream = streams.shift()) {
    try {
      // Every stream's first page precedes any second page under the shared call budget.
      if (budget.callsUsed >= inventoryCalls || performance.now() >= inventoryCutoff) {
        budget.check();
        stream.inventory.diagnostics.push("inventory_budget_exhausted");
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const page = await requestPage(budget, stream, inventoryCutoff);
      const continuing = applyPage(stream, page);
      if (stream.archived) {
        finishArchivePage(stream, continuing);
      }
      if (continuing) {
        if (stream.inventory.pages < MAX_PAGES) {
          streams.push(stream);
        } else {
          stream.inventory.diagnostics.push("page_bound_reached");
        }
      }
    } catch (error) {
      if (stream.archived && !(error instanceof BudgetExhausted)) {
        const { archive } = stream.state;
        archive.reusable = false;
        if (stream.cursor !== null && stream.inventory.pages === 0) {
          // A rejected continuation starts a fresh bounded pass behind the other parents.
          archive.at = observed;
          archive.children.clear();
          archive.cursor = null;
          stream.cursor = null;
          stream.cursors.clear();
          stream.inventory.diagnostics = [];
          streams.push(stream);
          continue;
        }
      }
      stream.inventory.diagnostics.push(
        error instanceof BudgetExhausted ? error.reason : "native_inventory_unavailable",
      );
    }
  }
  const visits: [ParentState, Iterator<string>][] = [];
  for (const state of states) {
    for (const child of state.rejected) {
      state.archive.children.delete(child);
      state.children.delete(child);
      state.observations.delete(child);
    }
    for (const [child, metadata] of state.children) {
      if (metadata === null && state.archive.children.delete(child)) {
        state.archive.reusable = false;
      }
    }
    state.health.live_children = [...state.activeChildren]
      .filter((child) => state.children.get(child) != null)
      .sort();
    const previouslyListed = [...state.archive.children.keys()]
      .filter((child) => !state.children.has(child))
      .sort();
    if (previouslyListed.length > 0) {
      state.health.previously_listed = previouslyListed;
    }
    const children = [...state.children.keys(), ...previouslyListed].sort();
    state.health.counts.discovered = children.length;
    if (children.length > MAX_CHILDREN) {
      state.health.diagnostics.push("child_bound_exceeded");
    }
    if (children.length > 0) {
      const cursor = cursors[state.parent];
      const start =
        isCanonicalUuid(cursor) && cursor !== state.parent
          ? children.findIndex((child) => child > cursor)
          : 0;
      const ordered =
        start > 0 ? [...children.slice(start), ...children.slice(0, start)] : children;
      const fresh: string[] = [];
      const previous: WorkerObservation[] = [];
      for (const child of ordered) {
        const row = state.children.has(child)
          ? state.children.get(child)
          : state.archive.children.get(child);
        const prior = state.observations.get(child);
        if (
          row != null &&
          row.status.type !== "active" &&
          prior?.updatedAt === row.updatedAt &&
          prior.threadStatus === row.status.type
        ) {
          previous.push(prior);
        } else {
          state.observations.delete(child);
          fresh.push(child);
        }
      }
      // A fully covered parent still gets one refreshed turn so current observations do not stall.
      if (fresh.length === 0) {
        fresh.push(previous.shift()!.childId);
      }
      if (previous.length > 0) {
        state.health.previously_observed = previous;
        for (const { childId, observedAt } of previous) {
          const result = childResult(
            observedAt,
            state.parent,
            childId,
            state.children.has(childId),
          );
          result.diagnostics.push("prior_observation_only");
          state.health.children.push(result);
        }
      }
      if (fresh.length > MAX_CHILDREN) {
        state.health.unvisited_child_ids = fresh.slice(MAX_CHILDREN, MAX_CHILDREN * 2);
      }
      visits.push([state, fresh.slice(0, MAX_CHILDREN).values()]);
    }
  }
  for (let visit = visits.shift(); visit !== undefined; visit = visits.shift()) {
    const [state, children] = visit;
    const next = children.next();
    if (next.done) {
      continue;
    }
    const child = next.value;
    const requestsBefore = budget.requestsStarted;
    // Child visits alternate between parents one at a time under the shared call budget.
    // eslint-disable-next-line no-await-in-loop
    const [health, observedTurn, metadata] = await childHealth(
      budget,
      observed,
      state.parent,
      child,
      state.children.has(child) ? (state.children.get(child) ?? null) : null,
      state.children.has(child),
    );
    state.health.children.push(health);
    if (budget.requestsStarted > requestsBefore) {
      state.health.next_child_after = child;
    }
    state.health.counts.observed += observedTurn ? 1 : 0;
    state.health.counts.validated += health.requires_parent_action ? 1 : 0;
    if (health.complete && health.lineage_verified && metadata !== null) {
      // Reinsert so equal timestamps still favour children observed in the current collection.
      state.observations.delete(child);
      state.observations.set(child, { ...progressChild(child, metadata), observedAt: observed });
    } else if (
      !health.lineage_verified &&
      !health.diagnostics.some((code) => code.startsWith("native_"))
    ) {
      state.archive.children.delete(child);
      state.observations.delete(child);
    }
    visits.push(visit);
  }
  for (const state of states) {
    const { health } = state;
    const inventories = Object.values(health.inventories);
    for (const inventory of inventories) {
      inventory.diagnostics = uniqueSorted(inventory.diagnostics);
      if (inventory.diagnostics.length > 0) {
        inventory.status =
          inventory.pages > 0 || inventory.diagnostics.includes("prior_inventory_only")
            ? "partial"
            : "unavailable";
        inventory.complete = false;
      }
    }
    const { counts } = health;
    counts.omitted = counts.discovered - counts.observed;
    const parts: (Inventory | ChildHealth)[] = [...inventories, ...health.children];
    health.complete = health.diagnostics.length === 0 && parts.every((part) => part.complete);
    if (!health.complete) {
      const unavailable = inventories.every((inventory) => inventory.status === "unavailable");
      health.status = unavailable ? "unavailable" : "partial";
      health.diagnostics = uniqueSorted([
        ...health.diagnostics,
        ...parts.flatMap((part) => part.diagnostics),
      ]);
      if (health.diagnostics.some((code) => code.includes("schema"))) {
        health.schema_status = "unavailable";
      }
    }
    if (inventories.some((inventory) => inventory.status === "unavailable")) {
      health.schema_status = "unknown";
    }
    health.budget = budget.metadata();
    health.progress = finishProgress(state);
  }
  return Object.fromEntries(states.map((state) => [state.parent, state.health]));
}

function isHealth(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  return HEALTH_STATUSES.includes(value.status) && Array.isArray(value.children);
}

function collectorUnavailable(reasonCode: string): Record<string, unknown> {
  return {
    children: [],
    complete: false,
    diagnostics: [{ reason_code: reasonCode }],
    schema_status: "unavailable",
    status: "unavailable",
  };
}

/**
 * The review's worker health for parents the caller has already scoped, under a deadline the
 * caller has already reserved. A collector failure marks every parent unavailable, never omitted.
 */
export async function workerHealth(
  clock: Clock,
  client: RpcClient,
  parents: readonly string[],
  cursors: Readonly<Record<string, string>> = {},
  progress: Readonly<Record<string, WorkerProgress>> = {},
): Promise<Record<string, Record<string, unknown>>> {
  if (parents.length === 0) {
    return {};
  }
  let reasonCode = "collector_unavailable";
  let result: Record<string, unknown> = {};
  try {
    const collected: unknown = await collectChildHealth(clock, client, parents, cursors, progress);
    if (!isRecord(collected)) {
      throw new Error("invalid collector result");
    }
    result = collected;
  } catch (error) {
    if (error instanceof NativeTimeout) {
      reasonCode = "collector_budget_exhausted";
    }
  }
  const entries: [string, Record<string, unknown>][] = [];
  for (const parent of parents) {
    const health = Object.hasOwn(result, parent) ? result[parent] : undefined;
    entries.push([parent, isHealth(health) ? health : collectorUnavailable(reasonCode)]);
  }
  return Object.fromEntries(entries);
}
