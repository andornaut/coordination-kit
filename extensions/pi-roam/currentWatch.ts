import {
  awaitWithContext,
  type Context,
  type ListOf,
  type NativeWatchable,
  type RefState,
  type Watchable,
  withCancel,
} from "@earendil-works/pi-roam/v1";

type JsonWatchHandle<T> = Awaited<ReturnType<Watchable<T>["watch"]>>;
type NativeWatchHandle<T> = Awaited<ReturnType<NativeWatchable<T>["watch"]>>;
type JsonWatchCall<T> = Parameters<Parameters<JsonWatchHandle<T>["start"]>[0]>[0];
type NativeWatchCall<T> = Parameters<Parameters<NativeWatchHandle<T>["start"]>[0]>[0];
type AnyWatchCall<T> = JsonWatchCall<T> | NativeWatchCall<T>;

/** A JSON or native handle accepted from an ordinary or direct keyed open. */
export type CurrentWatchHandle<T> = JsonWatchHandle<T> | NativeWatchHandle<T>;
/** The normalised listener outcome. Native value calls have `retired: false`. */
type CurrentWatchCall<T> =
  | { readonly kind: "value"; readonly value: T; readonly retired: boolean }
  | { readonly kind: "failed"; readonly error: unknown };
type CurrentWatchEnd = Awaited<JsonWatchHandle<unknown>["closed"]>;
/** Open a member with the supplied context. Direct keyed opens may return undefined when absent. */
export type CurrentWatchOpen<T> = (context: Context) => Promise<CurrentWatchHandle<T> | undefined>;
export type CurrentWatchOptions = {
  readonly label: string;
  /** One cancellable deadline for the helper's waits, validation and pagination. */
  readonly timeoutMs: number;
  /** Required live before member acquisition and after helper waits. Optional for native registries. */
  readonly reference?: NativeWatchable<RefState>;
};
export type CurrentWatch<T> = {
  /** The first listener value, never the handle's retained value. */
  readonly value: T;
  /** Throw if this value, another monitor or a reference is no longer current. */
  assertCurrent(): void;
};
export type CompleteListOptions<T> = CurrentWatchOptions & {
  readonly more?: (context: Context) => Promise<unknown>;
  /** Required for a paged list. It must identify the complete ordered page contents. */
  readonly pageKey?: (page: ListOf<T>) => string;
};

/** A deadline expiry, with the operation phase that was waiting when it fired. */
export class CurrentWatchTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly phase: string;

  constructor(label: string, timeoutMs: number, phase: string) {
    super(`${label} timed out during ${phase} after ${timeoutMs} ms`);
    this.name = "CurrentWatchTimeoutError";
    this.timeoutMs = timeoutMs;
    this.phase = phase;
  }
}

type ErasedHandle = { stop(): Promise<CurrentWatchEnd> };
type Acquisition = { losing: boolean };
type Cleanup = { readonly error: unknown } | undefined;
type MonitorPolicy<T> = {
  readonly reference: boolean;
  readonly waitForLive: boolean;
  readonly loading: (call: CurrentWatchCall<T>) => boolean;
  readonly first: (label: string, call: CurrentWatchCall<T>) => T;
  readonly later: (label: string, call: CurrentWatchCall<T>) => Error;
};
type Monitor<T> = {
  readonly token: object;
  readonly label: string;
  readonly policy: MonitorPolicy<T>;
  readonly state: NativeWatchable<RefState> | undefined;
  readonly queue: CurrentWatchCall<T>[];
  accepting: boolean;
  advancing: boolean;
  waitingForLive: boolean;
  readonly value: T;
  assertLocal(allowQueue: boolean): void;
};
type Operation = {
  readonly caller: Context;
  readonly context: Context;
  readonly cancel: (reason?: unknown) => void;
  readonly label: string;
  readonly timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly handles: Set<ErasedHandle>;
  readonly children: Set<Operation>;
  readonly pending: Set<Acquisition>;
  readonly checks: Map<object, (allowQueue: boolean) => void>;
  readonly stopByHandle: Map<ErasedHandle, Promise<CurrentWatchEnd>>;
  readonly stopPromises: Promise<unknown>[];
  readonly failurePromise: Promise<Error>;
  readonly resolveFailure: (error: Error) => void;
  failure: Error | undefined;
  phase: string;
  stopped: boolean;
  stopPromise: Promise<Cleanup> | undefined;
  fail(error: Error): void;
  assertCurrent(allowToken?: object): void;
  stop(): Promise<Cleanup>;
};

function referenceStateError(label: string, state: RefState): Error {
  if (state.kind === "failed") {
    return new Error(`${label} failed; reference state is not live`, {
      cause: state.cause.error,
    });
  }
  if (state.kind === "ended") {
    return new Error(`${label} ended; reference state is not live`, { cause: state.error });
  }
  return new Error(`${label} is ${state.kind}; reference state is not live`);
}

export function requireLiveState(label: string, state: RefState): void {
  if (state.kind !== "live") {
    throw referenceStateError(label, state);
  }
}

function watchEndError(label: string, end: CurrentWatchEnd): Error {
  return new Error(`${label} watch ended (${end.kind}); no current value is available`, {
    cause: "error" in end ? end.error : undefined,
  });
}

function memberCallError(label: string, call: CurrentWatchCall<unknown>, phase: string): Error {
  if (call.kind === "failed") {
    return new Error(`${label} ${phase} failed`, { cause: call.error });
  }
  if (call.retired) {
    return new Error(`${label} ${phase} returned a retired value`);
  }
  return new Error(`${label} ${phase} changed; the captured value is stale`);
}

function memberValue<T>(label: string, call: CurrentWatchCall<T>): T {
  if (call.kind === "failed" || call.retired) {
    throw memberCallError(label, call, "first listener call");
  }
  return call.value;
}

function referenceValue(label: string, call: CurrentWatchCall<RefState>): RefState {
  if (call.kind === "failed") {
    throw new Error(`${label} first listener call failed`, { cause: call.error });
  }
  requireLiveState(label, call.value);
  return call.value;
}

function laterReferenceError(label: string, call: CurrentWatchCall<RefState>): Error {
  if (call.kind === "failed") {
    return new Error(`${label} failed during validation`, { cause: call.error });
  }
  if (call.value.kind === "live") {
    return new Error(`${label} changed during validation; reference state is not current`);
  }
  return referenceStateError(label, call.value);
}

function memberPolicy<T>(): MonitorPolicy<T> {
  return {
    first: memberValue,
    later: (label, call) => memberCallError(label, call, "during validation"),
    loading: () => false,
    reference: false,
    waitForLive: false,
  };
}

function referencePolicy(waitForLive: boolean): MonitorPolicy<RefState> {
  return {
    first: referenceValue,
    later: laterReferenceError,
    loading: (call) => waitForLive && call.kind === "value" && call.value.kind === "loading",
    reference: true,
    waitForLive,
  };
}

const operationParents = new WeakMap<Context, Operation>();

function trackStop(operation: Operation, stopping: Promise<unknown>): void {
  operation.stopPromises.push(stopping);
  void stopping.catch(() => {});
}

function stopHandle(operation: Operation, handle: ErasedHandle): Promise<CurrentWatchEnd> {
  const existing = operation.stopByHandle.get(handle);
  if (existing !== undefined) {
    return existing;
  }
  const stopping = Promise.resolve().then(() => handle.stop());
  operation.stopByHandle.set(handle, stopping);
  trackStop(operation, stopping);
  return stopping;
}

function createOperation(caller: Context, options: CurrentWatchOptions): Operation {
  const { label, timeoutMs } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`${label} needs a finite positive timeoutMs`);
  }
  const parent = operationParents.get(caller);
  if (parent?.stopped) {
    throw new Error(`${label} is stopped`);
  }
  const scope = withCancel(caller);
  let resolveFailure!: (error: Error) => void;
  const failurePromise = new Promise<Error>((resolve) => {
    resolveFailure = resolve;
  });
  const operation: Operation = {
    assertCurrent(allowToken) {
      if (operation.failure !== undefined) {
        throw operation.failure;
      }
      operation.caller.abortSignal?.throwIfAborted();
      if (!operation.stopped) {
        operation.context.abortSignal?.throwIfAborted();
      }
      for (const [token, check] of operation.checks) {
        check(token === allowToken);
      }
    },
    caller,
    cancel: scope.cancel,
    checks: new Map(),
    children: new Set(),
    context: scope.context,
    fail(error) {
      if (operation.failure !== undefined || operation.stopped) {
        return;
      }
      operation.failure = error;
      operation.resolveFailure(error);
      operation.cancel(error);
    },
    failure: undefined,
    failurePromise,
    handles: new Set(),
    label,
    pending: new Set(),
    phase: "setup",
    resolveFailure,
    stop() {
      if (operation.stopPromise !== undefined) {
        return operation.stopPromise;
      }
      operation.stopped = true;
      if (operation.timer !== undefined) {
        clearTimeout(operation.timer);
        operation.timer = undefined;
      }
      for (const pending of operation.pending) {
        pending.losing = true;
      }
      operation.cancel(new Error(`${label} stopped`));
      for (const child of operation.children) {
        const stopping = Promise.resolve()
          .then(() => child.stop())
          .then((cleanup) => {
            if (cleanup !== undefined) {
              throw cleanup.error;
            }
          });
        trackStop(operation, stopping);
      }
      for (const handle of operation.handles) {
        void stopHandle(operation, handle);
      }
      operation.stopPromise = (async () => {
        let cleanup: Cleanup;
        let index = 0;
        while (index < operation.stopPromises.length) {
          const batch = operation.stopPromises.slice(index);
          index = operation.stopPromises.length;
          // Late opens can add stops while this batch settles; drain it before checking again.
          // eslint-disable-next-line no-await-in-loop
          for (const result of await Promise.allSettled(batch)) {
            if (result.status === "rejected" && cleanup === undefined) {
              cleanup = { error: result.reason };
            }
          }
        }
        return cleanup;
      })();
      return operation.stopPromise;
    },
    stopByHandle: new Map(),
    stopPromise: undefined,
    stopPromises: [],
    stopped: false,
    timeoutMs,
    timer: undefined,
  };
  if (parent !== undefined) {
    parent.children.add(operation);
  }
  operationParents.set(operation.context, operation);
  operation.timer = setTimeout(() => {
    operation.fail(new CurrentWatchTimeoutError(label, timeoutMs, operation.phase));
  }, timeoutMs);
  return operation;
}

export function assertActive(operation: Operation, label: string, allowToken?: object): void {
  if (operation.stopped) {
    throw new Error(`${label} is stopped`);
  }
  operation.assertCurrent(allowToken);
}

async function waitFor<T>(
  operation: Operation,
  promise: Promise<T>,
  label: string,
  phase: string,
  closed?: Promise<CurrentWatchEnd>,
  allowToken?: object,
): Promise<T> {
  const previous = operation.phase;
  operation.phase = phase;
  const failure = operation.failurePromise.then((error): never => {
    throw error;
  });
  void failure.catch(() => {});
  let raced: Promise<T>;
  if (closed === undefined) {
    raced = Promise.race([promise, failure]);
  } else {
    const ended = closed.then((end): never => {
      throw watchEndError(label, end);
    });
    void ended.catch(() => {});
    raced = Promise.race([promise, failure, ended]);
  }
  void raced.catch(() => {});
  try {
    assertActive(operation, label, allowToken);
    const result = await awaitWithContext(raced, operation.context);
    assertActive(operation, label, allowToken);
    return result;
  } finally {
    operation.phase = previous;
  }
}

async function acquire<T>(
  operation: Operation,
  open: CurrentWatchOpen<T>,
  label: string,
): Promise<CurrentWatchHandle<T>> {
  const record: Acquisition = { losing: false };
  operation.pending.add(record);
  let acquired = false;
  const opening = Promise.resolve().then(() => {
    assertActive(operation, label);
    return open(operation.context);
  });
  const tracked = opening.then(
    (handle) => {
      operation.pending.delete(record);
      if (handle === undefined) {
        return undefined;
      }
      operation.handles.add(handle);
      if (operation.stopped || record.losing) {
        void stopHandle(operation, handle);
      }
      return handle;
    },
    (error: unknown) => {
      operation.pending.delete(record);
      throw error;
    },
  );
  void tracked.catch(() => {});
  try {
    const handle = await waitFor(operation, tracked, label, "watch acquisition");
    if (handle === undefined) {
      const failure = new Error(`${label} watch acquisition returned no watch`);
      operation.fail(failure);
      throw failure;
    }
    acquired = true;
    return handle;
  } catch (error) {
    if (operation.failure !== undefined) {
      throw operation.failure;
    }
    if (
      operation.caller.abortSignal?.aborted === true ||
      operation.context.abortSignal?.aborted === true
    ) {
      throw error;
    }
    const failure = new Error(`${label} watch acquisition failed`, { cause: error });
    operation.fail(failure);
    throw failure;
  } finally {
    if (!acquired) {
      // The open callback and stop run in separate turns. Early handles are registered; late
      // handles read this flag. Both writers only set true, so no update can be lost.
      // eslint-disable-next-line require-atomic-updates
      record.losing = true;
    }
  }
}

function normaliseCall<T>(call: AnyWatchCall<T>): CurrentWatchCall<T> {
  if (call.kind === "failed") {
    return call;
  }
  return {
    kind: "value",
    retired: "retired" in call ? call.retired : false,
    value: call.value,
  };
}

function startHandle<T>(
  handle: CurrentWatchHandle<T>,
  listener: (call: CurrentWatchCall<T>, context: Context) => Promise<void>,
): void {
  // Both public handle kinds have the same lifecycle; their call payloads are normalised here.
  const start = handle.start as unknown as (
    listener: (call: AnyWatchCall<T>, context: Context) => Promise<void>,
  ) => void;
  start.call(handle, (call, context) => listener(normaliseCall(call), context));
}

async function openMonitor<T>(
  operation: Operation,
  open: CurrentWatchOpen<T>,
  label: string,
  policy: MonitorPolicy<T>,
  state?: NativeWatchable<RefState>,
  ready?: (value: T) => boolean,
): Promise<Monitor<T>> {
  if (
    policy.reference &&
    state !== undefined &&
    (!policy.waitForLive || state.value.kind !== "loading")
  ) {
    requireLiveState(label, state.value);
  }
  const handle = await acquire(operation, open, label);
  let value!: T;
  let first = true;
  let waitingForReady = ready !== undefined;
  let resolveFirst!: (call: CurrentWatchCall<T>) => void;
  const firstPromise = new Promise<CurrentWatchCall<T>>((resolve) => {
    resolveFirst = resolve;
  });
  const monitor: Monitor<T> = {
    accepting: false,
    advancing: false,
    assertLocal(allowQueue) {
      if (!allowQueue && monitor.queue.length > 0) {
        throw policy.later(label, monitor.queue[0]!);
      }
      if (state !== undefined) {
        if (!monitor.waitingForLive || state.value.kind !== "loading") {
          requireLiveState(label, state.value);
        }
      }
    },
    label,
    policy,
    queue: [],
    state,
    token: {},
    get value() {
      return value;
    },
    waitingForLive: policy.reference && policy.waitForLive,
  };
  operation.checks.set(monitor.token, (allowQueue) => monitor.assertLocal(allowQueue));
  void handle.closed.then((end) => {
    if (!operation.stopped) {
      operation.fail(watchEndError(label, end));
    }
  });
  try {
    startHandle(handle, (call) => {
      if (waitingForReady && ready !== undefined) {
        try {
          const candidate = policy.first(label, call);
          if (ready(candidate)) {
            value = candidate;
            waitingForReady = false;
            first = false;
            resolveFirst(call);
          }
        } catch (error) {
          operation.fail(
            error instanceof Error
              ? error
              : new Error(`${label} member read failed`, { cause: error }),
          );
        }
        return Promise.resolve();
      }
      if (first) {
        if (policy.loading(call)) {
          return Promise.resolve();
        }
        first = false;
        resolveFirst(call);
      } else if (policy.reference || !monitor.accepting || call.kind === "failed" || call.retired) {
        operation.fail(policy.later(label, call));
      } else {
        monitor.queue.push(call);
      }
      return Promise.resolve();
    });
    const call = await waitFor(
      operation,
      firstPromise,
      label,
      "first listener outcome",
      handle.closed,
    );
    if (ready === undefined) {
      value = policy.first(label, call);
    }
    // Listener callbacks and this continuation are serialized turns. This is the only later write;
    // subsequent reference calls fail the operation rather than writing newer monitor state.
    // eslint-disable-next-line require-atomic-updates
    monitor.waitingForLive = false;
    operation.assertCurrent();
    return monitor;
  } catch (error) {
    if (operation.failure === undefined && !operation.context.abortSignal?.aborted) {
      operation.fail(
        error instanceof Error ? error : new Error(`${label} member read failed`, { cause: error }),
      );
    }
    throw operation.failure ?? error;
  }
}

async function openMember<T>(
  operation: Operation,
  open: CurrentWatchOpen<T>,
  options: CurrentWatchOptions,
  ready?: (value: T) => boolean,
): Promise<Monitor<T>> {
  const reference = options.reference;
  if (reference !== undefined) {
    await openMonitor(
      operation,
      (child) => reference.watch(child),
      `${options.label} reference`,
      referencePolicy(false),
      reference,
    );
  }
  return openMonitor(operation, open, options.label, memberPolicy<T>(), undefined, ready);
}

function currentView<T>(operation: Operation, monitor: Monitor<T>): CurrentWatch<T> {
  return {
    assertCurrent: () => assertActive(operation, operation.label),
    get value() {
      return monitor.value;
    },
  };
}

export async function withOperation<R>(
  context: Context,
  options: CurrentWatchOptions,
  use: (operation: Operation) => Promise<R>,
): Promise<R> {
  const operation = createOperation(context, options);
  let result!: R;
  let failure: unknown;
  let failed = false;
  try {
    result = await waitFor(
      operation,
      Promise.resolve().then(() => {
        assertActive(operation, options.label);
        return use(operation);
      }),
      options.label,
      "validation",
    );
    await waitFor(operation, Promise.resolve(), options.label, "final current check");
  } catch (error) {
    failed = true;
    failure = error;
  }
  let cleanup: Cleanup;
  try {
    cleanup = await operation.stop();
  } catch (error) {
    cleanup = { error };
  }
  if (failed) {
    throw failure;
  }
  if (operation.failure !== undefined) {
    throw operation.failure;
  }
  if (cleanup !== undefined) {
    throw cleanup.error;
  }
  operation.assertCurrent();
  return result;
}

/** Wait for a live reference under the deadline, then keep it current throughout USE. */
export async function withLiveReference<R>(
  reference: NativeWatchable<RefState>,
  context: Context,
  options: Omit<CurrentWatchOptions, "reference">,
  use: (current: CurrentWatch<RefState>, context: Context) => Promise<R>,
): Promise<R> {
  return withOperation(context, options, async (operation) => {
    const monitor = await openMonitor(
      operation,
      (child) => reference.watch(child),
      options.label,
      referencePolicy(true),
      reference,
    );
    return use(currentView(operation, monitor), operation.context);
  });
}

/**
 * Acquire and validate one current member value. USE must use the supplied context for its awaits
 * and call `current.assertCurrent()` after caller-owned awaits. Acquired watches stop on every
 * exit; a late losing open is stopped when it arrives.
 */
export async function withCurrentWatch<T, R>(
  open: CurrentWatchOpen<T>,
  context: Context,
  options: CurrentWatchOptions,
  use: (current: CurrentWatch<T>, context: Context) => Promise<R>,
): Promise<R> {
  return withOperation(context, options, async (operation) => {
    const monitor = await openMember(operation, open, options);
    return use(currentView(operation, monitor), operation.context);
  });
}

/**
 * Return the first valid value satisfying READY, keeping the same watch open while waiting.
 * Intermediate values stay inside the monitor; changes after readiness fail final validation.
 */
export async function withCurrentValue<T>(
  open: CurrentWatchOpen<T>,
  context: Context,
  options: CurrentWatchOptions,
  ready: (value: T) => boolean,
): Promise<T> {
  return withOperation(context, options, async (operation) => {
    const monitor = await openMember(operation, open, options, ready);
    return monitor.value;
  });
}

async function advanceMonitor<T>(
  operation: Operation,
  monitor: Monitor<T>,
  more: (context: Context) => Promise<unknown>,
): Promise<T> {
  if (monitor.policy.reference || monitor.advancing) {
    throw new Error(`${monitor.label} cannot advance a reference or concurrent page`);
  }
  monitor.advancing = true;
  monitor.accepting = true;
  try {
    operation.assertCurrent(monitor.token);
    await waitFor(
      operation,
      Promise.resolve().then(() => {
        assertActive(operation, monitor.label, monitor.token);
        return more(operation.context);
      }),
      monitor.label,
      "page request",
      undefined,
      monitor.token,
    );
    operation.assertCurrent(monitor.token);
    // `more` resolves after showing rows. Give its queued listener one microtask, then refuse idle.
    await waitFor(
      operation,
      Promise.resolve(),
      monitor.label,
      "page delivery",
      undefined,
      monitor.token,
    );
    if (monitor.queue.length === 0) {
      throw new Error(`${monitor.label} did not advance; lookup is incomplete`);
    }
    operation.assertCurrent(monitor.token);
    const call = monitor.queue.shift();
    if (call === undefined) {
      throw new Error(`${monitor.label} returned no current page`);
    }
    if (call.kind === "failed" || call.retired) {
      throw monitor.policy.later(monitor.label, call);
    }
    const value = call.value;
    operation.assertCurrent();
    return value;
  } finally {
    monitor.accepting = false;
    monitor.advancing = false;
  }
}

/**
 * Read a whole list, or every page through `more`, under one current-watch operation. An idle
 * `more` fails after one listener-delivery microtask. A full-page key detects idle and repeated
 * pages. The last value's rows are returned because list values contain rows loaded so far. Supply
 * USE to keep row validation inside the watch; otherwise rows return after cleanup.
 */
export function readCompleteList<T>(
  open: CurrentWatchOpen<ListOf<T>>,
  context: Context,
  options: CompleteListOptions<T>,
): Promise<T[]>;
export function readCompleteList<T, R>(
  open: CurrentWatchOpen<ListOf<T>>,
  context: Context,
  options: CompleteListOptions<T>,
  use: (rows: readonly T[], context: Context) => Promise<R>,
): Promise<R>;
export async function readCompleteList<T, R>(
  open: CurrentWatchOpen<ListOf<T>>,
  context: Context,
  options: CompleteListOptions<T>,
  use?: (rows: readonly T[], context: Context) => Promise<R>,
): Promise<T[] | R> {
  return withOperation(context, options, async (operation) => {
    const monitor = await openMember(operation, open, options);
    let current = monitor.value;
    const more = options.more;
    const keyOf = options.pageKey;
    const seen = new Set<string>();
    if (current.moreAfter !== false && current.moreAfter !== true) {
      throw new Error(`${options.label} has malformed pagination`);
    }
    if (current.moreAfter === true) {
      if (more === undefined) {
        throw new Error(`${options.label} is incomplete; more is required`);
      }
      if (keyOf === undefined) {
        throw new Error(`${options.label} needs a full-page key for pagination`);
      }
      seen.add(keyOf(current));
    }
    for (;;) {
      operation.assertCurrent();
      if (current.moreAfter === false) {
        break;
      }
      if (current.moreAfter !== true) {
        throw new Error(`${options.label} has malformed pagination`);
      }
      if (more === undefined || keyOf === undefined) {
        throw new Error(`${options.label} is incomplete; more and a full-page key are required`);
      }
      const load = more;
      const key = keyOf;
      const previousKey = key(current);
      // Each page depends on the previous page and the monitor's single queued outcome.
      // eslint-disable-next-line no-await-in-loop
      const next = await advanceMonitor(operation, monitor, (child) => load(child));
      if (next === current) {
        throw new Error(`${options.label} did not advance; lookup is incomplete`);
      }
      if (next.moreAfter !== false && next.moreAfter !== true) {
        throw new Error(`${options.label} has malformed pagination`);
      }
      const nextKey = key(next);
      if (nextKey === previousKey) {
        throw new Error(`${options.label} did not advance; lookup is incomplete`);
      }
      if (seen.has(nextKey)) {
        throw new Error(`${options.label} repeated a page; lookup is incomplete`);
      }
      seen.add(nextKey);
      current = next;
    }
    operation.assertCurrent();
    const rows = [...current.rows];
    return use === undefined ? rows : use(rows, operation.context);
  });
}
