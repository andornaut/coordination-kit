import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CALLER_VARIABLES as PI_ROAM_CALLER_VARIABLES } from "../../../extensions/pi-roam/root.ts";
import { CALLER_VARIABLES as CLI_CALLER_VARIABLES } from "../../../src/adapters/shared/caller.ts";

const FIRST = "01900000-0000-7000-8000-0000000000a1";
const WAIT = { interval: 50, timeout: 20_000 };

interface Model {
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
}

const MODEL: Model = { provider: "provider", model: "model", thinking: "medium" };
const OTHER_MODEL: Model = { ...MODEL, thinking: "high" };
const dataModule = (source: string): string => `data:text/javascript,${encodeURIComponent(source)}`;

const WORKER_V1_STUB = dataModule(`
export const admin = "admin";
export const viewer = "viewer";
export const ThingsList = "ThingsList";
export function obj(fields) { return { kind: "object", fields }; }
export function str() { return { kind: "string" }; }
export function nul() { return { kind: "null" }; }
export function method(input, output) { return { input, output }; }
export function checkValue(schema, value) {
  if (schema?.kind !== "object") return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "expected an object";
  for (const key of Object.keys(schema.fields)) {
    if (!(key in value)) return "missing " + key;
  }
  if (typeof value.workspaceRoot !== "string") return "workspaceRoot must be a string";
  if (value.model !== null) {
    if (typeof value.model !== "object" || value.model === null) return "invalid model";
    for (const key of ["provider", "model", "thinking"]) {
      if (typeof value.model[key] !== "string") return "invalid model " + key;
    }
  }
  return undefined;
}
export function idOf(kind, row) { return row.kind === kind.name ? row.thing : undefined; }
export function withTicks(reference, name) { return reference[name]; }
export function defineFacet(setup) { return setup; }
export function contribute(host, _name, register) { register(host.self); }
export function plugin(name) {
  return {
    name,
    id: (part) => name + "." + part,
    selection: (part) => ({ name: part }),
    messages: (catalog) => ({ message: (key) => catalog.en[key] }),
    thing: (kind, config) => ({ name: kind, contract: kind + "-contract", ...config }),
    thingValue: (kind, name, config) => ({ kind, name, ...config }),
  };
}
export function awaitWithContext(promise, context) {
  const signal = context.abortSignal;
  if (!signal) return promise;
  const reason = () => signal.reason instanceof Error ? signal.reason : new Error("aborted");
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(reason());
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(reason());
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
export function withCancel(context) {
  const controller = new AbortController();
  const parent = context.abortSignal;
  return {
    context: {
      ...context,
      testHelperDepth: (context.testHelperDepth ?? 0) + 1,
      abortSignal: parent === undefined
        ? controller.signal
        : AbortSignal.any([parent, controller.signal]),
    },
    cancel: (reason) => controller.abort(reason),
  };
}
export async function until(source, done, context) {
  const watch = await source.watch(context);
  let abandon = () => undefined;
  try {
    context.abortSignal?.throwIfAborted();
    if (done(watch.value)) return watch.value;
    return await new Promise((resolve, reject) => {
      abandon = () => reject(context.abortSignal?.reason ?? new Error("cancelled"));
      context.abortSignal?.addEventListener("abort", abandon, { once: true });
      watch.closed.then((end) => reject(end.error ?? new Error("watch " + end.kind)));
      try {
        watch.start(async (call) => {
          try {
            if (call.kind === "failed") {
              reject(call.error);
            } else if (call.retired) {
              reject(new Error("retired watch value"));
            } else if (done(call.value)) {
              resolve(call.value);
            }
          } catch (error) {
            reject(error);
          }
        });
      } catch (error) {
        reject(error);
      }
    });
  } finally {
    context.abortSignal?.removeEventListener("abort", abandon);
    await watch.stop();
  }
}
`);

const WORKER_RUNTIME_STUB = dataModule(`
export const ToolTask = "ToolTask";
export const WorkerRuntime = "WorkerRuntime";
export function defineExtension(extension) { return extension; }
export function hook(_task, config) { return config; }
// This runs the real hook but has no Chord reference-lease seam. Watch assertions below cover
// WorkerWatch handles only, not release of the host's references.
export function chord(fn, context) { return fn(context.server); }
`);
const WORKER_HARNESS_STUB = dataModule(`
export const HarnessPlugins = "HarnessPlugins";
export const HeldThings = "HeldThings";
export const SessionSettings = "SessionSettings";
`);
const WORKER_ENV_STUB = dataModule(`export const ThisDevice = { name: "ThisDevice" };`);
const WORKER_MODEL_STUB = dataModule(`
export const ModelChoice = { kind: "model" };
export const ModelChoiceOrNull = { kind: "model-or-null" };
`);

type WorkerFacet = (host: unknown) => void;
type ReadContractRoot = (
  context: unknown,
  session: string,
  timeoutMs?: number,
) => Promise<{ readonly workspaceRoot: string; readonly model: Model | null }>;
interface WorkerModules {
  readonly facet: WorkerFacet;
  readonly readRoot: ReadContractRoot;
}

/** Load the real worker, contract, plugin and root modules with only their host peers stubbed. */
function loadWorkerModules(): WorkerModules {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@earendil-works/pi-roam/v1") {
        return { shortCircuit: true, url: WORKER_V1_STUB };
      }
      if (specifier === "@earendil-works/pi-roam/v1/worker") {
        return { shortCircuit: true, url: WORKER_RUNTIME_STUB };
      }
      if (specifier === "@earendil-works/pi-roam/v1/worker/harness") {
        return { shortCircuit: true, url: WORKER_HARNESS_STUB };
      }
      if (specifier === "@earendil-works/pi-roam/v1/environments") {
        return { shortCircuit: true, url: WORKER_ENV_STUB };
      }
      if (
        specifier === "@earendil-works/pi-roam/v1/harness" ||
        specifier === "@earendil-works/pi-roam/v1/sessions"
      ) {
        return { shortCircuit: true, url: WORKER_MODEL_STUB };
      }
      if (specifier.startsWith("@earendil-works/pi-roam/")) {
        throw new Error(`missing worker stub for ${specifier}`);
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const load = createRequire(import.meta.url);
    const folder = new URL("../../../extensions/pi-roam/", import.meta.url);
    for (const name of ["worker.ts", "contract.ts", "currentWatch.ts", "plugin.ts", "root.ts"]) {
      delete load.cache[fileURLToPath(new URL(name, folder))];
    }
    const path = fileURLToPath(new URL("worker.ts", folder));
    const worker = load(path) as { readonly default: WorkerFacet };
    const contract = load(fileURLToPath(new URL("contract.ts", folder))) as {
      readonly readCoordinationRoot: ReadContractRoot;
    };
    return { facet: worker.default, readRoot: contract.readCoordinationRoot };
  } finally {
    hooks.deregister();
  }
}

interface WorkerContext {
  readonly abortSignal?: AbortSignal;
  readonly server?: unknown;
  readonly testHelperDepth?: number;
}

// Contract root reads nest two cancellation scopes. Fault acquisition two only outside such a
// read; acquisition three also covers a worker with an additional contract read before its watch.
const isWorkerSecondListAcquisition = (acquisition: number, helperDepth: number): boolean =>
  acquisition === 2 ? helperDepth <= 1 : acquisition === 3;

const WORKER_CONFIRMATION_LIST_ACQUISITION = 2;
const FINAL_READ_LIST_ACQUISITION = 3;
const FINAL_ROOT_MODEL_ACQUISITION = 3;
const FINAL_READ_ROOT_ACQUISITION = 3;
const FINAL_READ_MODEL_ACQUISITION = 4;

interface WatchEnd {
  readonly kind: string;
  readonly error?: unknown;
}

type WatchCall<T> =
  | { readonly kind: "value"; readonly value: T; readonly retired: boolean }
  | { readonly kind: "failed"; readonly error: unknown };

type WatchListener<T> = (call: WatchCall<T>) => Promise<void>;

/** One mutable watchable with controllable acquisition and listener outcomes. */
class WorkerWatch<T> {
  readonly handles = new Set<WorkerHandle<T>>();
  onOpen: ((handle: WorkerHandle<T>, acquisition: number) => void) | undefined = undefined;
  onRead: (() => void) | undefined = undefined;
  onStop: ((handle: WorkerHandle<T>) => void) | undefined = undefined;
  openGate:
    ((acquisition: number, context: WorkerContext) => Promise<void> | undefined) | undefined =
    undefined;
  moreHandler: ((context: WorkerContext) => Promise<unknown>) | undefined = undefined;
  private current: T;
  private acquisitions = 0;
  private stops = 0;
  private readonly opened = new Map<number, WorkerHandle<T>>();

  constructor(value: T) {
    this.current = value;
  }

  get value(): T {
    this.onRead?.();
    return this.current;
  }

  get active(): number {
    return this.handles.size;
  }

  get acquired(): number {
    return this.acquisitions;
  }

  get stopCalls(): number {
    return this.stops;
  }

  getHandle(acquisition: number): WorkerHandle<T> | undefined {
    return this.opened.get(acquisition);
  }

  recordStop(): void {
    this.stops += 1;
  }

  watch(context: WorkerContext): Promise<WorkerHandle<T>> {
    if (context.abortSignal?.aborted === true) {
      return Promise.reject(context.abortSignal.reason);
    }
    this.acquisitions += 1;
    const acquisition = this.acquisitions;
    const open = (): WorkerHandle<T> => {
      const handle = new WorkerHandle(this, context);
      this.opened.set(acquisition, handle);
      this.onOpen?.(handle, acquisition);
      this.handles.add(handle);
      return handle;
    };
    const gate = this.openGate?.(acquisition, context);
    return gate === undefined ? Promise.resolve().then(open) : gate.then(open);
  }

  publish(value: T): void {
    this.emit({ kind: "value", value, retired: false });
  }

  emit(call: WatchCall<T>): void {
    if (call.kind === "value") {
      this.current = call.value;
    }
    for (const handle of [...this.handles]) {
      handle.emit(call);
    }
  }

  async more(context: WorkerContext): Promise<unknown> {
    if (this.moreHandler === undefined) {
      throw new Error("unexpected watch pagination");
    }
    return this.moreHandler(context);
  }
}

class WorkerHandle<T> {
  readonly closed: Promise<WatchEnd>;
  retainedValue: T;
  firstCall: WatchCall<T> | undefined = undefined;
  endOnStart: WatchEnd | undefined = undefined;
  private readonly context: WorkerContext;
  private readonly source: WorkerWatch<T>;
  private listener: WatchListener<T> | undefined = undefined;
  private resolveClosed: (end: WatchEnd) => void = () => undefined;
  private stopped = false;

  constructor(source: WorkerWatch<T>, context: WorkerContext) {
    this.source = source;
    this.context = context;
    this.retainedValue = source.value;
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    context.abortSignal?.addEventListener("abort", this.abort, { once: true });
  }

  private readonly abort = (): void => {
    void this.stop();
  };

  get value(): T {
    return this.retainedValue;
  }

  get helperDepth(): number {
    return this.context.testHelperDepth ?? 0;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  start(listener: WatchListener<T>): void {
    if (this.stopped) {
      throw new Error("watch is closed");
    }
    this.listener = listener;
    const first: WatchCall<T> = this.firstCall ?? {
      kind: "value",
      value: this.retainedValue,
      retired: false,
    };
    queueMicrotask(() => {
      if (this.endOnStart !== undefined) {
        this.finish(this.endOnStart);
        return;
      }
      this.emit(first);
    });
  }

  emit(call: WatchCall<T>): void {
    if (this.stopped || this.listener === undefined) {
      return;
    }
    void Promise.resolve(this.listener(call)).catch((error: unknown) => {
      this.finish({ kind: "failed", error });
    });
  }

  publish(value: T): void {
    this.emit({ kind: "value", value, retired: false });
  }

  stop(): Promise<WatchEnd> {
    this.source.recordStop();
    this.finish({ kind: "stopped" });
    return this.closed;
  }

  private finish(end: WatchEnd): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.listener = undefined;
    this.source.handles.delete(this);
    this.context.abortSignal?.removeEventListener("abort", this.abort);
    this.resolveClosed(end);
    this.source.onStop?.(this);
  }
}

interface RefState {
  readonly kind: string;
  readonly cause?: unknown;
  readonly error?: unknown;
}

interface MetadataRow {
  readonly thing: string;
  readonly kind: string;
  readonly name: string;
  readonly hidden: boolean;
  readonly available: boolean;
  readonly letIn: boolean;
  readonly blocked: unknown;
}

interface MetadataList {
  readonly rows: MetadataRow[];
  readonly moreAfter: boolean;
}

type MetadataMode =
  | "enabled"
  | "pending"
  | "empty"
  | "malformed"
  | "empty-value"
  | "hidden"
  | "duplicate"
  | "blocked"
  | "unavailable"
  | "wrong-kind"
  | "wrong-name"
  | "failed"
  | "failed-list"
  | "loading-list"
  | "stale-list"
  | "paged-list";
interface WorkerOptions {
  readonly metadata?: MetadataMode;
  readonly agentModel?: Model | null;
  readonly settingsModel?: Model | null;
  readonly settingsState?: SettingsState;
  readonly metadataContract?: boolean;
  readonly secondListOutcome?:
    | "failed"
    | "ended"
    | "paged"
    | "retired"
    | "empty"
    | "duplicate"
    | "hidden"
    | "wrong-name"
    | "unavailable"
    | "wrong-kind";
  readonly finalRootModelOutcome?: "non-null";
  readonly finalMetadataOutcome?: "pending" | "root-changed";
  readonly pendingListAcquisition?: boolean;
  readonly failListAfterFinalRead?: boolean;
}

interface KnownSettingsState {
  readonly known: true;
  readonly ended: boolean;
  readonly main: string;
  readonly model: Model | null;
  readonly location: null;
  readonly conversations: Map<string, unknown>;
}

type SettingsState =
  KnownSettingsState | { readonly known: false; readonly ended: boolean } | null | undefined;

interface ToolResult {
  readonly arguments: { readonly command: string; readonly preserved: string };
}

type WorkerBeforeTool = (
  call: {
    readonly name: string;
    readonly arguments: { readonly command: string; readonly preserved: string };
  },
  api: unknown,
  context: WorkerContext,
) => Promise<ToolResult | undefined>;

interface WorkerHarness {
  readonly base: string;
  readonly metadataRootPath: string;
  readonly legacyRootPath: string;
  readonly agentModel: WorkerWatch<Model | null>;
  readonly settings: WorkerWatch<SettingsState>;
  readonly metadataModel: WorkerWatch<Model | null>;
  readonly metadataList: WorkerWatch<MetadataList>;
  readonly listState: WorkerWatch<RefState>;
  readonly metadataState: WorkerWatch<RefState>;
  readonly rootValue: WorkerWatch<string>;
  readonly controller: AbortController;
  readonly releaseListOpen: () => void;
  readonly secondListOutcomeAcquisition: number | undefined;
  readonly pendingListAcquisition: number | undefined;
  readonly reads: () => number;
  readonly activeWatches: () => number;
  run(command?: string, name?: string): Promise<ToolResult | undefined>;
  readRoot(): ReturnType<ReadContractRoot>;
  expected(root?: string, command?: string): ToolResult;
  publishSettings(model: Model | null): void;
  expectClosed(): Promise<void>;
  close(): Promise<void>;
}

function knownSettings(model: Model | null): KnownSettingsState {
  return {
    known: true,
    ended: false,
    main: "1",
    model,
    location: null,
    conversations: new Map(),
  };
}

function makeRoot(base: string, name: string) {
  const root = join(base, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  return { root };
}

/** Build a safe worker host around the real hook, with mutable model and metadata authorities. */
function makeWorkerHarness(
  options: WorkerOptions,
  temporaryFolder: () => string,
  facet: WorkerFacet,
  readContractRoot: ReadContractRoot,
): WorkerHarness {
  const base = temporaryFolder();
  const metadataRoot = makeRoot(base, "metadata");
  const legacyRoot = makeRoot(base, "legacy");
  const metadataRootPath = realpathSync(metadataRoot.root);
  const legacyRootPath = realpathSync(legacyRoot.root);
  const metadataMode = options.metadata ?? "enabled";

  const watches: { readonly active: number }[] = [];
  const watch = <T>(value: T): WorkerWatch<T> => {
    const created = new WorkerWatch(value);
    watches.push(created);
    return created;
  };
  const live = (): RefState => ({ kind: "live" });
  const agentModel = watch<Model | null>(
    options.agentModel === undefined ? MODEL : options.agentModel,
  );
  const agent = {
    state: watch<RefState>(live()),
    model: agentModel,
  };
  const machine = { state: watch<RefState>(live()) };
  const holding = watch({
    agent,
    things: new Map([
      ["device", [{ kind: "ThisDevice", thing: "synthetic-machine", ref: machine }]],
    ]),
  });
  const settings = watch<SettingsState>(
    "settingsState" in options
      ? options.settingsState
      : knownSettings(options.settingsModel === undefined ? MODEL : options.settingsModel),
  );

  const validRow: MetadataRow = {
    thing: `${FIRST}-root`,
    kind: "root",
    name: "Coordination Kit root",
    hidden: false,
    available: true,
    letIn: true,
    blocked: null,
  };
  // ThingsList rows are caller-filtered. Visible rows cannot prove that a hidden second root is
  // absent. These cases validate the readable row and refuse duplicate visible rows; they do not
  // claim complete uniqueness or eliminate that residual hazard.
  let rows = [validRow];
  if (
    metadataMode === "empty" ||
    metadataMode === "failed-list" ||
    metadataMode === "loading-list" ||
    metadataMode === "stale-list"
  ) {
    rows = [];
  } else if (metadataMode === "duplicate") {
    rows = [validRow, { ...validRow, thing: `${FIRST}-root-2` }];
  } else if (metadataMode === "hidden") {
    rows = [{ ...validRow, hidden: true }];
  } else if (metadataMode === "blocked") {
    rows = [{ ...validRow, blocked: { reason: "locked" } }];
  } else if (metadataMode === "unavailable") {
    rows = [{ ...validRow, available: false }];
  } else if (metadataMode === "wrong-kind") {
    rows = [{ ...validRow, kind: "other" }];
  } else if (metadataMode === "wrong-name") {
    rows = [{ ...validRow, name: "other" }];
  }
  const metadataList = watch<MetadataList>({
    rows,
    moreAfter: metadataMode === "paged-list",
  });
  let secondListOutcomeAcquisition: number | undefined;
  // Fault only the worker confirmation read. Later contract reads stay valid and cannot mask it.
  metadataList.onOpen = (handle, acquisition) => {
    if (
      options.secondListOutcome === undefined ||
      acquisition !== WORKER_CONFIRMATION_LIST_ACQUISITION ||
      handle.helperDepth > 1
    ) {
      return;
    }
    secondListOutcomeAcquisition = acquisition;
    // Retain the same complete valid value while making only the first listener outcome unusable.
    handle.retainedValue = metadataList.value;
    if (options.secondListOutcome === "failed") {
      handle.firstCall = {
        kind: "failed",
        error: new Error("second metadata watch failed"),
      };
    } else if (options.secondListOutcome === "ended") {
      handle.endOnStart = {
        kind: "ended",
        error: new Error("second metadata watch ended"),
      };
    } else if (options.secondListOutcome === "retired") {
      handle.firstCall = {
        kind: "value",
        value: { rows: [validRow], moreAfter: false },
        retired: true,
      };
    } else {
      let rows = [validRow];
      let moreAfter = false;
      if (options.secondListOutcome === "paged") {
        moreAfter = true;
      } else if (options.secondListOutcome === "empty") {
        rows = [];
      } else if (options.secondListOutcome === "duplicate") {
        rows = [validRow, { ...validRow, thing: `${FIRST}-root-2` }];
      } else if (options.secondListOutcome === "hidden") {
        rows = [{ ...validRow, hidden: true }];
      } else if (options.secondListOutcome === "wrong-name") {
        rows = [{ ...validRow, name: "other" }];
      } else if (options.secondListOutcome === "unavailable") {
        rows = [{ ...validRow, available: false }];
      } else if (options.secondListOutcome === "wrong-kind") {
        rows = [{ ...validRow, kind: "other" }];
      }
      handle.firstCall = {
        kind: "value",
        value: { rows, moreAfter },
        retired: false,
      };
    }
  };
  let releaseListOpen: () => void = () => undefined;
  let pendingListAcquisition: number | undefined;
  if (options.pendingListAcquisition === true) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    releaseListOpen = release;
    metadataList.openGate = (acquisition, context) => {
      if (!isWorkerSecondListAcquisition(acquisition, context.testHelperDepth ?? 0)) {
        return undefined;
      }
      pendingListAcquisition = acquisition;
      return gate;
    };
  }
  const listState = watch<RefState>(
    metadataMode === "failed-list"
      ? { kind: "failed", cause: new Error("filtered metadata list") }
      : metadataMode === "loading-list"
        ? { kind: "loading" }
        : metadataMode === "stale-list"
          ? { kind: "ended", error: new Error("stale metadata list") }
          : live(),
  );
  const metadataState = watch<RefState>(
    metadataMode === "failed" ? { kind: "failed", cause: new Error("metadata failed") } : live(),
  );
  const metadataModel = watch<Model | null>(metadataMode === "pending" ? MODEL : null);
  let finalModelRead = false;
  let listFailureQueued = false;
  metadataModel.onOpen = (handle, acquisition) => {
    if (
      (options.finalRootModelOutcome === "non-null" &&
        acquisition === FINAL_ROOT_MODEL_ACQUISITION) ||
      (options.finalMetadataOutcome === "pending" && acquisition === FINAL_READ_MODEL_ACQUISITION)
    ) {
      handle.firstCall = { kind: "value", value: MODEL, retired: false };
    }
  };
  metadataModel.onRead = () => {
    if (
      options.failListAfterFinalRead === true &&
      metadataList.acquired === FINAL_READ_LIST_ACQUISITION
    ) {
      finalModelRead = true;
    }
  };
  listState.onRead = () => {
    if (
      !finalModelRead ||
      listFailureQueued ||
      metadataList.getHandle(FINAL_READ_LIST_ACQUISITION)?.isStopped !== true ||
      listState.getHandle(FINAL_READ_LIST_ACQUISITION)?.isStopped !== true
    ) {
      return;
    }
    listFailureQueued = true;
    // The final read has cleaned up its own handles. Queue the failure for the outer confirmation's
    // next assertion without making the final read's own post-cleanup check fail synchronously.
    queueMicrotask(() => {
      listState.publish({
        kind: "failed",
        cause: new Error("metadata list failed after final read"),
      });
    });
  };
  const rootValue = watch(
    metadataMode === "malformed"
      ? "relative-root"
      : metadataMode === "empty-value"
        ? ""
        : metadataRootPath,
  );
  rootValue.onOpen = (handle, acquisition) => {
    if (
      options.finalMetadataOutcome === "root-changed" &&
      acquisition === FINAL_READ_ROOT_ACQUISITION
    ) {
      handle.firstCall = { kind: "value", value: legacyRootPath, retired: false };
    }
  };
  const metadataReference = {
    state: metadataState,
    read: { workspaceRoot: rootValue, model: metadataModel },
  };

  const controller = new AbortController();
  let reads = 0;
  const server = {
    abortSignal: controller.signal,
    get: async (token: unknown) => {
      reads += 1;
      if (token === "ThingsList") {
        return {
          state: listState,
          list: metadataList,
          more: (child: WorkerContext) => metadataList.more(child),
        };
      }
      if (token === "root-contract") {
        if (options.metadataContract === false) {
          throw new Error("old server has no root contract");
        }
        return metadataReference;
      }
      throw new Error("unexpected worker context read");
    },
  };
  const context = { abortSignal: controller.signal, server };
  let beforeTool: WorkerBeforeTool | undefined;
  facet({
    self: {
      registry: (token: unknown) => {
        if (token === "WorkerRuntime") return { value: { session: FIRST } };
        if (token === "SessionSettings") return settings;
        if (token === "HeldThings") return holding;
        throw new Error("unexpected worker registry");
      },
      contribute: (_token: unknown, extensions: unknown) => {
        const extension = (extensions as { hooks: { beforeTool: WorkerBeforeTool }[] }[])[0]!;
        beforeTool = extension.hooks[0]!.beforeTool;
      },
    },
  });
  if (beforeTool === undefined) {
    throw new Error("the real worker hook was not registered");
  }
  const hook = beforeTool;
  const calls: Promise<unknown>[] = [];
  const activeWatches = () => watches.reduce((total, each) => total + each.active, 0);
  const expectClosed = () => vi.waitFor(() => expect(activeWatches()).toBe(0), WAIT);
  const shellQuote = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;
  const unsetPrefix = ["COORDINATION_KIT_ROOT", ...PI_ROAM_CALLER_VARIABLES]
    .map((name) => `unset ${name}`)
    .join("\n");
  const expected = (root = metadataRootPath, command = "printf ok"): ToolResult => ({
    arguments: {
      command:
        `${unsetPrefix}\n` +
        `export PI_ROAM_SESSION_ID=${shellQuote(FIRST)}\n` +
        `export COORDINATION_KIT_ROOT=${shellQuote(root)}\n${command}`,
      preserved: "yes",
    },
  });

  return {
    base,
    metadataRootPath,
    legacyRootPath,
    agentModel,
    settings,
    metadataModel,
    metadataList,
    listState,
    metadataState,
    rootValue,
    controller,
    releaseListOpen: () => releaseListOpen(),
    get secondListOutcomeAcquisition() {
      return secondListOutcomeAcquisition;
    },
    get pendingListAcquisition() {
      return pendingListAcquisition;
    },
    reads: () => reads,
    activeWatches,
    readRoot: () => readContractRoot(server, FIRST),
    run: (command = "printf ok", name = "bash") => {
      const result = hook({ name, arguments: { command, preserved: "yes" } }, {}, context);
      calls.push(result);
      return result;
    },
    expected,
    publishSettings: (model) => settings.publish(knownSettings(model)),
    expectClosed,
    close: async () => {
      controller.abort(new Error("test cleanup"));
      await Promise.allSettled(calls);
      await expectClosed();
    },
  };
}

const flushWorker = () => new Promise<void>((resolve) => setImmediate(resolve));

type Outcome<T> =
  | { readonly status: "resolved"; readonly value: T }
  | { readonly status: "rejected"; readonly reason: unknown };

function observe<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ status: "resolved", value }),
    (reason: unknown) => ({ status: "rejected", reason }),
  );
}

function captureUnhandled(): { readonly reasons: unknown[]; readonly restore: () => void } {
  const reasons: unknown[] = [];
  const listener = (reason: unknown): void => {
    reasons.push(reason);
  };
  process.on("unhandledRejection", listener);
  return {
    reasons,
    restore: () => {
      process.off("unhandledRejection", listener);
    },
  };
}

async function expectRefusal<T>(outcome: Promise<Outcome<T>>, pattern?: RegExp): Promise<void> {
  const result = await outcome;
  expect(result.status).toBe("rejected");
  if (result.status === "rejected") {
    expect(result.reason).toBeInstanceOf(Error);
    if (pattern !== undefined) {
      expect((result.reason as Error).message).toMatch(pattern);
    }
  }
}

const SETTINGS_REFUSALS: {
  readonly label: string;
  readonly state: SettingsState;
  readonly message: string;
}[] = [
  {
    label: "undefined",
    state: undefined,
    message: "Coordination Kit session settings are not confirmed",
  },
  {
    label: "null",
    state: null,
    message: "Coordination Kit session settings are unavailable",
  },
  {
    label: "known:false",
    state: { known: false, ended: false },
    message: "Coordination Kit session ended before its settings were confirmed",
  },
  {
    label: "ended:true",
    state: { ...knownSettings(MODEL), ended: true },
    message: "Coordination Kit session has ended",
  },
];

const SECOND_METADATA_WATCH_REFUSALS: {
  readonly outcome: NonNullable<WorkerOptions["secondListOutcome"]>;
  readonly pattern: RegExp;
}[] = [
  {
    outcome: "failed",
    pattern: /first listener call failed|watch acquisition failed|second metadata watch failed/u,
  },
  { outcome: "ended", pattern: /watch ended|no current value/u },
  { outcome: "paged", pattern: /incomplete|paged|pagination/u },
  { outcome: "retired", pattern: /retired/u },
  { outcome: "empty", pattern: /absent or unreadable/u },
  { outcome: "duplicate", pattern: /exactly one usable visible/u },
  { outcome: "hidden", pattern: /root metadata is hidden/u },
  { outcome: "wrong-name", pattern: /wrong name/u },
  { outcome: "unavailable", pattern: /root metadata is unavailable/u },
  { outcome: "wrong-kind", pattern: /wrong kind/u },
];

const METADATA_REFUSALS: {
  readonly mode: MetadataMode;
  readonly pattern: RegExp | undefined;
}[] = [
  { mode: "malformed", pattern: /absolute|workspaceRoot/u },
  { mode: "empty-value", pattern: /empty|workspaceRoot/u },
  { mode: "hidden", pattern: /hidden/u },
  { mode: "duplicate", pattern: /exactly one|duplicate/u },
  { mode: "blocked", pattern: /unavailable|blocked/u },
  { mode: "unavailable", pattern: /unavailable/u },
  { mode: "wrong-kind", pattern: /wrong kind/u },
  { mode: "wrong-name", pattern: /wrong name/u },
  { mode: "failed", pattern: /failed|unavailable/u },
  { mode: "empty", pattern: undefined },
  { mode: "failed-list", pattern: undefined },
  { mode: "loading-list", pattern: undefined },
  { mode: "stale-list", pattern: undefined },
  { mode: "paged-list", pattern: undefined },
];

const CONTRACT_METADATA_REFUSALS: {
  readonly mode: MetadataMode;
  readonly pattern: RegExp;
}[] = [
  { mode: "empty", pattern: /absent or unreadable/u },
  { mode: "paged-list", pattern: /incomplete or paged/u },
  { mode: "duplicate", pattern: /exactly one usable visible/u },
  { mode: "hidden", pattern: /root metadata is hidden/u },
  { mode: "wrong-name", pattern: /wrong name/u },
  { mode: "unavailable", pattern: /root metadata is unavailable/u },
];

describe("Pi Roam worker root authority", () => {
  const modules = loadWorkerModules();
  const facet = modules.facet;
  const directories: string[] = [];
  const harnesses: WorkerHarness[] = [];
  const temporaryFolder = (): string => {
    const path = mkdtempSync(join(tmpdir(), "ck-pi-roam-worker-"));
    directories.push(path);
    return path;
  };
  const make = (options: WorkerOptions = {}): WorkerHarness => {
    const harness = makeWorkerHarness(options, temporaryFolder, facet, modules.readRoot);
    harnesses.push(harness);
    return harness;
  };

  afterEach(async () => {
    const closed = await Promise.allSettled(harnesses.splice(0).map((harness) => harness.close()));
    for (const path of directories.splice(0)) {
      rmSync(path, { force: true, recursive: true });
    }
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const result of closed) {
      if (result.status === "rejected") throw result.reason;
    }
  });

  it("passes non-bash tools through without reading root evidence", async () => {
    const harness = make();
    await expect(harness.run("printf ok", "read")).resolves.toBeUndefined();
    expect(harness.reads()).toBe(0);
    expect(harness.activeWatches()).toBe(0);
  });

  it.each(SETTINGS_REFUSALS)(
    "refuses $label settings with the exact cause, no ToolResult and watch cleanup",
    async ({ state, message }) => {
      const harness = make({ settingsState: state });
      const result = await observe(harness.run());
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason).toBeInstanceOf(Error);
        expect((result.reason as Error).message).toBe(message);
        expect((result.reason as Error).cause).toBeUndefined();
      }
      await harness.expectClosed();
    },
  );

  it("writes the exact enabled prefix and replaces every ambient caller variable", async () => {
    const harness = make();
    expect(PI_ROAM_CALLER_VARIABLES).toEqual(CLI_CALLER_VARIABLES);
    const names = ["COORDINATION_KIT_ROOT", ...CLI_CALLER_VARIABLES];
    const ambient = Object.fromEntries(names.map((name) => [name, `ambient-${name}`]));
    for (const [name, value] of Object.entries(ambient)) {
      vi.stubEnv(name, value);
    }
    const command = names
      .map((name) => `printf '%s\\036%s\\036' '${name}' "\${${name}-}"`)
      .join("\n");
    const result = await harness.run(command);
    expect(result).toEqual(harness.expected(harness.metadataRootPath, command));
    const output = execFileSync("/bin/sh", ["-c", result!.arguments.command], {
      encoding: "utf8",
      env: { ...process.env, ...ambient },
    });
    const fields = output.split("\u001e");
    const seen = Object.fromEntries(
      names.map((name, index) => [fields[index * 2]!, fields[index * 2 + 1]!]),
    );
    const confirmed: Readonly<Record<string, string>> = {
      COORDINATION_KIT_ROOT: harness.metadataRootPath,
      PI_ROAM_SESSION_ID: FIRST,
    };
    expect(seen).toEqual(Object.fromEntries(names.map((name) => [name, confirmed[name] ?? ""])));
    await harness.expectClosed();
  });

  it("waits for AgentKind when enabled settings already match", async () => {
    const harness = make({ agentModel: null, settingsModel: MODEL });
    const outcome = observe(harness.run());
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(harness.agentModel.active).toBeGreaterThan(0), WAIT);
    expect(settled).toBe(false);
    harness.agentModel.publish(MODEL);
    await expect(outcome).resolves.toEqual({ status: "resolved", value: harness.expected() });
    await harness.expectClosed();
  });

  it("waits for settings when enabled AgentKind already matches", async () => {
    const harness = make({ agentModel: MODEL, settingsModel: null });
    const outcome = observe(harness.run());
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(harness.settings.active).toBeGreaterThan(0), WAIT);
    expect(settled).toBe(false);
    harness.publishSettings(MODEL);
    await expect(outcome).resolves.toEqual({ status: "resolved", value: harness.expected() });
    await harness.expectClosed();
  });

  it("refuses enabled dual-null models and closes every watch", async () => {
    const harness = make({ agentModel: null, settingsModel: null });
    await expectRefusal(observe(harness.run()), /confirmed session model/u);
    await harness.expectClosed();
  });

  it("refuses different enabled non-null models", async () => {
    const harness = make({ agentModel: MODEL, settingsModel: OTHER_MODEL });
    await expectRefusal(
      observe(harness.run()),
      /^Coordination Kit root AgentKind and SessionSettings models differ$/u,
    );
    await harness.expectClosed();
  });

  it("refuses a different pending non-null model", async () => {
    const harness = make({ metadata: "pending", agentModel: OTHER_MODEL, settingsModel: MODEL });
    await expectRefusal(observe(harness.run()), /conflicts/u);
    await harness.expectClosed();
  });

  it("refuses metadata that changes during enabled catch-up", async () => {
    const harness = make({ settingsModel: null });
    const outcome = observe(harness.run());
    await vi.waitFor(() => expect(harness.settings.active).toBeGreaterThan(0), WAIT);
    harness.metadataModel.publish(MODEL);
    await expectRefusal(outcome, /metadata changed/u);
    await harness.expectClosed();
  });

  it("refuses a root change while pending metadata is being awaited", async () => {
    const harness = make({ metadata: "pending" });
    const outcome = observe(harness.run());
    await vi.waitFor(() => expect(harness.metadataModel.active).toBeGreaterThan(0), WAIT);
    harness.rootValue.publish(harness.legacyRootPath);
    await expectRefusal(outcome, /metadata|root|changed/u);
    await harness.expectClosed();
  });

  it("refuses a non-null final root-model first value before the final contract read", async () => {
    const harness = make({ finalRootModelOutcome: "non-null" });

    await expectRefusal(observe(harness.run()), /metadata changed/u);
    expect(harness.metadataModel.acquired).toBe(FINAL_ROOT_MODEL_ACQUISITION);
    expect(harness.metadataList.acquired).toBe(WORKER_CONFIRMATION_LIST_ACQUISITION);
    await harness.expectClosed();
  });

  it("refuses pending metadata returned by the final contract read", async () => {
    const harness = make({ finalMetadataOutcome: "pending" });

    await expectRefusal(observe(harness.run()), /metadata changed/u);
    expect(harness.metadataList.acquired).toBe(FINAL_READ_LIST_ACQUISITION);
    expect(harness.metadataModel.acquired).toBe(FINAL_READ_MODEL_ACQUISITION);
    await harness.expectClosed();
  });

  it("refuses a root change returned by the final contract read", async () => {
    const harness = make({ finalMetadataOutcome: "root-changed" });

    await expectRefusal(observe(harness.run()), /metadata changed/u);
    expect(harness.metadataList.acquired).toBe(FINAL_READ_LIST_ACQUISITION);
    expect(harness.rootValue.acquired).toBe(FINAL_READ_ROOT_ACQUISITION);
    await harness.expectClosed();
  });

  it("accepts pending model authorities before metadata is cleared", async () => {
    const harness = make({ metadata: "pending", agentModel: null, settingsModel: null });
    const outcome = observe(harness.run());
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(harness.agentModel.active).toBeGreaterThan(0), WAIT);
    harness.agentModel.publish(MODEL);
    await flushWorker();
    expect(settled).toBe(false);
    harness.publishSettings(MODEL);
    await flushWorker();
    expect(settled).toBe(false);
    harness.metadataModel.publish(null);
    await expect(outcome).resolves.toEqual({ status: "resolved", value: harness.expected() });
    await harness.expectClosed();
  });

  it("resumes when settings catch up after pending metadata is cleared", async () => {
    const harness = make({ metadata: "pending", agentModel: MODEL, settingsModel: null });
    const outcome = observe(harness.run());
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(harness.metadataModel.active).toBeGreaterThan(0), WAIT);
    harness.metadataModel.publish(null);
    await flushWorker();
    expect(settled).toBe(false);
    harness.publishSettings(MODEL);
    await expect(outcome).resolves.toEqual({ status: "resolved", value: harness.expected() });
    await harness.expectClosed();
  });

  it("resumes when AgentKind catches up after pending metadata is cleared", async () => {
    const harness = make({ metadata: "pending", agentModel: null, settingsModel: MODEL });
    const outcome = observe(harness.run());
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(harness.metadataModel.active).toBeGreaterThan(0), WAIT);
    harness.metadataModel.publish(null);
    await flushWorker();
    expect(settled).toBe(false);
    harness.agentModel.publish(MODEL);
    await expect(outcome).resolves.toEqual({ status: "resolved", value: harness.expected() });
    await harness.expectClosed();
  });

  it.each(SECOND_METADATA_WATCH_REFUSALS)(
    "refuses a $outcome second metadata watch after valid initial validation",
    async ({ outcome, pattern }) => {
      const harness = make({ secondListOutcome: outcome });
      await expectRefusal(observe(harness.run()), pattern);
      const faulted = harness.secondListOutcomeAcquisition;
      expect(faulted).toBe(WORKER_CONFIRMATION_LIST_ACQUISITION);
      expect(harness.metadataList.acquired).toBe(faulted);
      expect(harness.metadataList.value).toEqual({
        rows: [expect.objectContaining({ thing: `${FIRST}-root` })],
        moreAfter: false,
      });
      await harness.expectClosed();
    },
  );

  it.each(CONTRACT_METADATA_REFUSALS)(
    "refuses $mode rows in the isolated contract reader",
    async ({ mode, pattern }) => {
      const harness = make({ metadata: mode });

      await expectRefusal(observe(harness.readRoot()), pattern);
      expect(harness.reads()).toBeGreaterThan(0);
      await harness.expectClosed();
    },
  );

  it("refuses list failure after the final metadata read without unhandled rejections", async () => {
    const harness = make({ failListAfterFinalRead: true });
    const unhandled = captureUnhandled();
    try {
      await expectRefusal(observe(harness.run()), /root list|reference state|metadata list/u);
      expect(harness.listState.value.kind).toBe("failed");
      await flushWorker();
      await harness.expectClosed();
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.restore();
    }
  });

  it("times out a pending metadata acquisition and stops its late open", async () => {
    vi.useFakeTimers();
    const harness = make({ pendingListAcquisition: true });
    const unhandled = captureUnhandled();
    let released = false;
    const release = (): void => {
      if (!released) {
        released = true;
        harness.releaseListOpen();
      }
    };
    try {
      let settled = false;
      const outcome = observe(harness.run());
      void outcome.then(() => {
        settled = true;
      });
      for (let turn = 0; turn < 8 && harness.pendingListAcquisition === undefined; turn += 1) {
        await vi.advanceTimersByTimeAsync(0);
      }
      const pending = harness.pendingListAcquisition;
      expect(pending).toBeGreaterThanOrEqual(2);
      expect(harness.metadataList.acquired).toBe(pending);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(true);
      const result = await outcome;
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({
          name: "CurrentWatchTimeoutError",
          timeoutMs: 60_000,
          phase: "watch acquisition",
        });
      }

      vi.useRealTimers();
      await harness.expectClosed();
      // Closing must not await an acquisition whose gate may never settle.
      await harness.close();
      const stopsBeforeRelease = harness.metadataList.stopCalls;
      release();
      await flushWorker();
      await flushWorker();
      await harness.expectClosed();
      expect(harness.metadataList.stopCalls).toBeGreaterThan(stopsBeforeRelease);
      expect(unhandled.reasons).toEqual([]);
    } finally {
      release();
      vi.useRealTimers();
      await flushWorker();
      unhandled.restore();
    }
  });

  it.each(METADATA_REFUSALS)(
    "refuses $mode metadata without legacy fallback",
    async ({ mode, pattern }) => {
      const harness = make({ metadata: mode });
      await expectRefusal(observe(harness.run()), pattern);
      await harness.expectClosed();
    },
  );

  it("refuses an older server with no root contract", async () => {
    const harness = make({ metadataContract: false });
    await expectRefusal(observe(harness.run()), /old server/u);
    await harness.expectClosed();
  });

  it("closes watches on caller cancellation without unhandled rejections", async () => {
    const harness = make({ settingsModel: null });
    const unhandled = captureUnhandled();
    try {
      const outcome = observe(harness.run());
      await vi.waitFor(() => expect(harness.settings.active).toBeGreaterThan(0), WAIT);
      harness.controller.abort(new Error("caller cancelled"));
      await expectRefusal(outcome, /caller cancelled|aborted/u);
      await flushWorker();
      await flushWorker();
      await harness.expectClosed();
      expect(unhandled.reasons).toEqual([]);
    } finally {
      unhandled.restore();
    }
  });
});
