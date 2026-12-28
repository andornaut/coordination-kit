// The wake service: one process per user that wakes the sessions of every workspace. It runs the
// command of each subscription, one run at a time, and never reads a workspace itself, so each
// workspace's own kit decides what a wake is. extensions/pi-roam/service.ts defines the protocol.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  statSync,
  unlinkSync,
  watch,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { basename, dirname, isAbsolute } from "node:path";

import {
  type Greeting,
  MAX_LINE,
  PROTOCOLS,
  readLines,
  type ServiceStatus,
  type Subscription,
} from "../../extensions/pi-roam/service.ts";
import { holdLockAsync, LockBusy, type LockHandle } from "../core/files/lock.ts";
import { isRecord } from "../core/validate.ts";

/** What a run reads as its input. */
interface RunInput {
  readonly event: "open" | "change" | "close";
  /** Names the subscription: a new one for each connection. */
  readonly id: string;
  /** What the last run returned, null at first. */
  readonly state: unknown;
}

/** What a run prints. */
interface RunOutput {
  readonly state: unknown;
  readonly notices: readonly unknown[];
  /** The files whose next change runs the command again. They need not exist. */
  readonly watch: readonly string[];
  /** Milliseconds after which it runs again in any case. */
  readonly after?: number;
}

const RUN_MS = 60_000;
const RUNS = 4;
const RETRY_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;
/**
 * How often every watched file is compared, for a change that the kernel did not report. macOS loses
 * those that come while Node.js adds a folder to its watch.
 */
const SWEEP_MS = process.platform === "darwin" ? 2_000 : 30_000;

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function subscriptionOf(value: unknown): Subscription | null {
  return isRecord(value) &&
    isStrings(value.command) &&
    value.command.length > 0 &&
    typeof value.cwd === "string" &&
    isAbsolute(value.cwd) &&
    isRecord(value.env) &&
    Object.values(value.env).every((item) => typeof item === "string")
    ? (value as unknown as Subscription)
    : null;
}

function outputOf(text: string): RunOutput {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    !Array.isArray(value.notices) ||
    !isStrings(value.watch) ||
    !value.watch.every(isAbsolute) ||
    (value.after !== undefined && !(Number.isSafeInteger(value.after) && Number(value.after) > 0))
  ) {
    throw new Error("the command printed no valid result");
  }
  return value as unknown as RunOutput;
}

/** Run the command of a subscription once. */
function run({ command, cwd, env }: Subscription, input: RunInput): Promise<RunOutput> {
  return new Promise((done, fail) => {
    const child = spawn(command[0]!, command.slice(1), { cwd, env, timeout: RUN_MS });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      if (out.length > MAX_LINE) {
        child.kill();
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err = (err + chunk).slice(0, 500);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${JSON.stringify(input)}\n`);
    child.on("error", fail);
    child.on("close", (code, signal) => {
      try {
        if (code !== 0) {
          throw new Error(`the command ended with ${signal ?? code}: ${err.trim()}`);
        }
        done(outputOf(out));
      } catch (error) {
        fail(error as Error);
      }
    });
  });
}

/** What changes when the file at PATH is written, replaced, created or removed. */
function signature(path: string): string {
  try {
    const { ctimeNs, ino, size } = statSync(path, { bigint: true });
    return `${ino} ${size} ${ctimeNs}`;
  } catch {
    return "";
  }
}

/** Calls back when a watched file may have changed. One kernel watch serves each folder. */
class Folders {
  readonly #folders = new Map<string, { readonly users: Set<() => void>; watcher?: FSWatcher }>();

  use(folder: string, changed: () => void): () => void {
    const entry = this.#folders.get(folder) ?? { users: new Set() };
    this.#folders.set(folder, entry);
    entry.users.add(changed);
    this.#watch(folder);
    return () => {
      entry.users.delete(changed);
      if (entry.users.size === 0) {
        entry.watcher?.close();
        this.#folders.delete(folder);
      }
    };
  }

  /** Watch the folders that did not exist or were replaced, then have every user look. */
  sweep(): void {
    for (const [folder, { users }] of this.#folders) {
      this.#watch(folder);
      users.forEach((changed) => changed());
    }
  }

  #watch(folder: string): void {
    const entry = this.#folders.get(folder)!;
    if (entry.watcher !== undefined) {
      return;
    }
    const drop = (): void => {
      entry.watcher?.close();
      delete entry.watcher;
    };
    try {
      entry.watcher = watch(folder, (event, name) => {
        // The folder itself was moved or removed.
        if (event === "rename" && name === basename(folder)) {
          drop();
        }
        entry.users.forEach((changed) => changed());
      });
      entry.watcher.on("error", drop);
    } catch {
      // The sweep tries again.
    }
  }
}

/** At most RUNS commands at once; the others wait their turn. */
class Turns {
  #free = RUNS;
  readonly #waiting: (() => void)[] = [];

  async take<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free === 0) {
      await new Promise<void>((next) => {
        this.#waiting.push(next);
      });
    } else {
      this.#free -= 1;
    }
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next === undefined) {
        this.#free += 1;
      } else {
        next();
      }
    }
  }
}

/** How grave a line of the log is, by the names that systemd gives the levels. */
export type Level = "error" | "warning" | "info" | "debug";
export type Log = (level: Level, line: string) => void;

const duration = (ms: number): string =>
  ms < 120_000 ? `${Math.ceil(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;

interface Shared {
  readonly folders: Folders;
  readonly turns: Turns;
  readonly log: Log;
  readonly retryMs: number;
}

/** Runs the command of one client until `close`, which gives it a last run when the client `left`. */
function serve(
  subscription: Subscription,
  { folders, log, retryMs, turns }: Shared,
  notify: (notice: unknown) => void,
): { readonly close: (left: boolean) => Promise<void> } {
  const id = randomUUID();
  let state: unknown = null;
  let event: RunInput["event"] = "open";
  let failures = 0;
  /** Why the last run failed. */
  let cause: string | undefined;
  const { cwd } = subscription;
  let closed = false;
  let due = false;
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  /** The watched files with their signature before the last run that knew them. */
  let seen = new Map<string, string>();
  const uses = new Map<string, () => void>();

  const look = (): void => {
    if ([...seen].some(([path, before]) => signature(path) !== before)) {
      start();
    }
  };
  const follow = (paths: readonly string[]): boolean => {
    const wanted = new Set(paths.map(dirname));
    for (const [folder, release] of uses) {
      if (!wanted.has(folder)) {
        release();
        uses.delete(folder);
      }
    }
    for (const folder of wanted) {
      if (!uses.has(folder)) {
        uses.set(folder, folders.use(folder, look));
      }
    }
    // A file that the run was not known to read may have changed since it did.
    const unknown = paths.some((path) => !seen.has(path));
    seen = new Map(paths.map((path) => [path, seen.get(path) ?? signature(path)]));
    return unknown;
  };
  const once = async (): Promise<void> => {
    seen = new Map([...seen.keys()].map((path) => [path, signature(path)]));
    try {
      const output = await turns.take(() => run(subscription, { event, id, state }));
      state = output.state;
      event = "change";
      if (failures > 0) {
        const times = failures === 1 ? "1 failure" : `${failures} failures`;
        log("info", `${cwd}: works again after ${times}`);
      }
      failures = 0;
      cause = undefined;
      if (closed) {
        return;
      }
      output.notices.forEach(notify);
      if (output.notices.length > 0) {
        log("debug", `${cwd}: sent a notice to its session`);
      }
      if (follow(output.watch)) {
        due = true;
      }
      if (output.after !== undefined) {
        timer = setTimeout(start, output.after);
      }
    } catch (error) {
      if (!closed) {
        failures += 1;
        const wait = Math.min(RETRY_MAX_MS, retryMs * 2 ** (failures - 1));
        const { message } = error as Error;
        const level = message === cause ? "debug" : "warning";
        cause = message;
        log(level, `${cwd}: ${message}; next try in ${duration(wait)}`);
        timer = setTimeout(start, wait);
      }
    }
  };
  const start = (): void => {
    due = true;
    if (running !== undefined || closed) {
      return;
    }
    running = (async () => {
      // eslint-disable-next-line no-unmodified-loop-condition -- close() sets it during a run
      while (due && !closed) {
        due = false;
        clearTimeout(timer);
        // eslint-disable-next-line no-await-in-loop
        await once();
      }
      running = undefined;
      // A change between the last look and here is found now.
      look();
    })();
  };
  log("debug", `${cwd}: a session connected`);
  start();
  return {
    close: async (left) => {
      closed = true;
      if (left) {
        log("debug", `${cwd}: a session left`);
      }
      clearTimeout(timer);
      uses.forEach((release) => release());
      await running;
      if (!left) {
        return;
      }
      try {
        await turns.take(() => run(subscription, { event: "close", id, state }));
      } catch (error) {
        log("warning", `${cwd}: ${(error as Error).message}`);
      }
    },
  };
}

/** A false result allows socket removal, so propagate errors that leave its state unknown. */
function answers(path: string): Promise<boolean> {
  return new Promise((done, fail) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
        done(false);
      } else {
        fail(error);
      }
    });
  });
}

export class ServiceRunning extends Error {}

/**
 * Hold PATH for the life of a service, and remove the socket that a crashed one left there. Without the
 * lock, two services that start at once could each take the socket of the other for such a one.
 */
async function holdPath(path: string): Promise<LockHandle> {
  const running = () => new ServiceRunning(`a service already runs at ${path}`);
  const lock = await holdLockAsync(`${path}.lock`, { nonBlocking: true }).catch(
    (error: unknown) => {
      throw error instanceof LockBusy ? running() : error;
    },
  );
  try {
    const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!found) {
      return lock;
    }
    if (!found.isSocket()) {
      throw new Error(`${path} is no socket, so the service does not replace it: move it away`);
    }
    if (await answers(path)) {
      throw running();
    }
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!current?.isSocket() || current.dev !== found.dev || current.ino !== found.ino) {
      throw new Error(`${path} changed during the service probe`);
    }
    unlinkSync(path);
    return lock;
  } catch (error) {
    lock.release();
    throw error;
  }
}

interface ServiceOptions {
  readonly path: string;
  readonly version: string;
  readonly log: Log;
  /** The first delay after a failed run. */
  readonly retryMs?: number;
  readonly sweepMs?: number;
}

/**
 * Start the service at `path`. `close` ends it without a last run for its clients, which live on and
 * connect to the next service.
 */
export async function startService({
  log,
  path,
  retryMs = RETRY_MS,
  sweepMs = SWEEP_MS,
  version,
}: ServiceOptions): Promise<{ readonly close: () => Promise<void> }> {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const lock = await holdPath(path);
  const shared: Shared = { folders: new Folders(), log, retryMs, turns: new Turns() };
  const startedAt = new Date().toISOString();
  // Shutdown must also close idle connections and status probes that never subscribe.
  const sockets = new Set<Socket>();
  const clients = new Map<Socket, ReturnType<typeof serve>>();
  const ending = new Set<Promise<void>>();
  const greeting: Greeting = { protocols: PROTOCOLS, service: "coordination-kit", version };
  const end = (socket: Socket, left: boolean): void => {
    const client = clients.get(socket);
    if (client !== undefined) {
      clients.delete(socket);
      const last = client.close(left).finally(() => ending.delete(last));
      ending.add(last);
    }
  };
  const server = createServer((socket) => {
    const send = (value: unknown): void => {
      socket.write(`${JSON.stringify(value)}\n`);
    };
    socket.on("error", () => undefined);
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      end(socket, true);
    });
    readLines(socket, (request) => {
      const subscription = subscriptionOf(request.subscribe);
      if (!PROTOCOLS.includes(request.protocol as number) || clients.has(socket)) {
        socket.destroy();
      } else if (subscription !== null) {
        clients.set(socket, serve(subscription, shared, send));
      } else if (request.status === true) {
        const status: ServiceStatus = {
          pid: process.pid,
          startedAt,
          subscriptions: clients.size,
        };
        send(status);
      } else {
        socket.destroy();
      }
    });
    send(greeting);
  });
  try {
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(path, done);
    });
    chmodSync(path, 0o600);
  } catch (error) {
    if (server.listening) {
      server.close();
    }
    lock.release();
    throw error;
  }
  const sweep = setInterval(() => shared.folders.sweep(), sweepMs);
  return {
    close: async () => {
      clearInterval(sweep);
      const stopped = new Promise((done) => {
        server.close(done);
      });
      for (const socket of sockets) {
        end(socket, false);
        socket.destroy();
      }
      await Promise.all(ending);
      await stopped;
      lock.release();
    },
  };
}
