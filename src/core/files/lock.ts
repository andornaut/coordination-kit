// Locks are those of flock(2), on an open file description this process owns.
//
// On macOS open(2) takes the lock; see openLocked. Elsewhere the process opens the lock file and
// passes that descriptor to `flock FD` from util-linux as its fd 3. flock(2) locks belong to the
// open file description, so the lock stays held after the flock child exits and is released when
// this process closes its descriptor or exits. That is the same lock a shell takes with
// `exec 9>file; flock 9`, so the two exclude each other. Node opens files close-on-exec, so spawned
// children never inherit a lock.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

interface LockOptions {
  /** Take a shared lock, which coexists with other shared ones; exclusive by default. */
  readonly shared?: boolean;
  /** Fail with LockBusy instead of waiting when another holder has the lock. */
  readonly nonBlocking?: boolean;
  /** Fail with LockBusy after waiting this many seconds. Ignored when nonBlocking. */
  readonly timeoutSeconds?: number;
  /**
   * Open the lock file read-only and never create it; a missing file fails with LockMissing.
   * flock(2) works on a read-only descriptor, so this locks files in read-only trees.
   */
  readonly readOnly?: boolean;
}

export interface LockHandle {
  readonly path: string;
  /** Release the lock. Idempotent. */
  release(): void;
}

export class LockBusy extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path}: lock is held by another process`);
    this.name = "LockBusy";
    this.path = path;
  }
}

export class LockError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "LockError";
    this.path = path;
  }
}

export class LockMissing extends LockError {
  constructor(path: string) {
    super(path, "lock file does not exist");
    this.name = "LockMissing";
  }
}

// flock exits with this code when -n or -w fails, distinguishing contention from errors.
const CONFLICT_EXIT = 75;
const LOCK_FD = "3";

function flockArgs(options: LockOptions): string[] {
  const args = [options.shared === true ? "-s" : "-x", "-E", String(CONFLICT_EXIT)];
  if (options.nonBlocking === true) {
    args.push("-n");
  } else if (options.timeoutSeconds !== undefined) {
    args.push("-w", String(options.timeoutSeconds));
  }
  args.push(LOCK_FD);
  return args;
}

function openLockFile(path: string, options: LockOptions, extra = 0): number {
  if (options.readOnly !== true) {
    return openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | extra,
      0o600,
    );
  }
  try {
    return openSync(path, constants.O_RDONLY | extra);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new LockMissing(path);
    }
    // Another holder, for openLocked.
    if (code === "EAGAIN") {
      throw error;
    }
    throw new LockError(path, `cannot open (${code ?? "error"})`);
  }
}

const isMac = process.platform === "darwin";
/** The flags of open(2) on macOS that take a lock, which Node.js does not name. */
const O_SHLOCK = 0x10;
const O_EXLOCK = 0x20;
/** How often a wait on macOS tries again: a waiting open(2) could not be ended. */
const RETRY_MS = 50;

/** The lock on macOS, or null while another holder has it. */
function openLocked(path: string, options: LockOptions): LockHandle | null {
  const lock = options.shared === true ? O_SHLOCK : O_EXLOCK;
  try {
    return handle(path, openLockFile(path, options, lock | constants.O_NONBLOCK));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EAGAIN") {
      return null;
    }
    throw error;
  }
}

/** Refuse once a wait that started at STARTED has had its time. */
function assertWaits(path: string, options: LockOptions, started: number): void {
  const { nonBlocking, timeoutSeconds = Infinity } = options;
  if (nonBlocking === true || performance.now() - started >= timeoutSeconds * 1000) {
    throw new LockBusy(path);
  }
}

function holdOnMac(path: string, options: LockOptions): LockHandle {
  const started = performance.now();
  for (;;) {
    const lock = openLocked(path, options);
    if (lock !== null) {
      return lock;
    }
    assertWaits(path, options, started);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
  }
}

async function holdOnMacAsync(path: string, options: LockOptions): Promise<LockHandle> {
  const started = performance.now();
  for (;;) {
    const lock = openLocked(path, options);
    if (lock !== null) {
      return lock;
    }
    assertWaits(path, options, started);
    // eslint-disable-next-line no-await-in-loop
    await setTimeout(RETRY_MS);
  }
}

function handle(path: string, fd: number): LockHandle {
  let open = true;
  return {
    path,
    release(): void {
      if (open) {
        open = false;
        closeSync(fd);
      }
    },
  };
}

function settle(path: string, fd: number, status: number | null, detail: string): LockHandle {
  if (status === 0) {
    return handle(path, fd);
  }
  closeSync(fd);
  if (status === CONFLICT_EXIT) {
    throw new LockBusy(path);
  }
  throw new LockError(path, `flock failed (${detail || `status ${String(status)}`})`);
}

/** Acquire the lock, blocking the event loop while waiting. */
export function holdLock(path: string, options: LockOptions = {}): LockHandle {
  if (isMac) {
    return holdOnMac(path, options);
  }
  const fd = openLockFile(path, options);
  const result = spawnSync("flock", flockArgs(options), {
    stdio: ["ignore", "ignore", "pipe", fd],
  });
  const detail = result.error?.message ?? result.stderr.toString("utf8").trim();
  return settle(path, fd, result.error === undefined ? result.status : null, detail);
}

/** Acquire the lock without blocking the event loop while waiting. */
export function holdLockAsync(path: string, options: LockOptions = {}): Promise<LockHandle> {
  if (isMac) {
    return holdOnMacAsync(path, options);
  }
  const fd = openLockFile(path, options);
  return new Promise((resolve, reject) => {
    const child = spawn("flock", flockArgs(options), { stdio: ["ignore", "ignore", "pipe", fd] });
    const stderr: Buffer[] = [];
    let done = false;
    const finish = (status: number | null, detail: string): void => {
      if (done) {
        return;
      }
      done = true;
      try {
        resolve(settle(path, fd, status, detail));
      } catch (failure) {
        reject(failure as Error);
      }
    };
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (status) => finish(status, Buffer.concat(stderr).toString("utf8").trim()));
  });
}

/** Run `fn` while holding the lock. A returned promise keeps the lock until it settles. */
export function withLock<T>(path: string, fn: () => T, options: LockOptions = {}): T {
  const lock = holdLock(path, options);
  let result: T;
  try {
    result = fn();
  } catch (error) {
    lock.release();
    throw error;
  }
  if (result instanceof Promise) {
    return result.finally(() => lock.release()) as T;
  }
  lock.release();
  return result;
}
