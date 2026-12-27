// Wake server: a stdio MCP server started by the recipient Claude session itself. It answers the
// MCP handshake and, after `notifications/initialized`, emits one notification per increase of the
// conversation's wake file seq. A wake names the senders only: the recipient pulls its messages.
import { isRecord } from "../../core/validate.ts";
import { wakeText, type WakeWatcher } from "../shared/wakeFile.ts";
import { initializeResult, wakeNotification } from "./protocol.ts";

/** Writes one complete line synchronously; throws when the channel output is unusable. */
export type LineWriter = (line: string) => void;

type Json = Record<string, unknown>;

interface Message {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

function parseMessage(line: string): Json | null {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(message) ? message : null;
}

/** Answer requests; returns true once the client reports initialization. */
function handle(write: LineWriter, listCommand: string, message: Message): boolean {
  if (!Object.hasOwn(message, "id")) {
    return message.method === "notifications/initialized";
  }
  const { id, method, params } = message;
  let reply: Json;
  if (method === "initialize") {
    reply = { id, jsonrpc: "2.0", result: initializeResult(params, listCommand) };
  } else if (method === "ping") {
    reply = { id, jsonrpc: "2.0", result: {} };
  } else {
    reply = { error: { code: -32601, message: "method not found" }, id, jsonrpc: "2.0" };
  }
  write(`${JSON.stringify(reply)}\n`);
  return false;
}

interface ServeOptions {
  /** The exact `msg list` command the handshake and each wake name. */
  readonly listCommand: string;
  readonly pollMs: number;
  /** Polled after every message and every poll; each seq increase emits one notification. */
  readonly wake: WakeWatcher;
  /** Run a pending notification under the workspace wake lease; false when it did not run. */
  readonly publishWake: (publish: () => void) => boolean;
  /** Whether the client completed the handshake with the server this one replaced. */
  readonly initialized: boolean;
  /** Called on every timed poll that holds no partial input; may replace the process. */
  readonly replace?: (initialized: boolean) => void;
  /** Called on every timed poll that holds no partial input, before `replace`. */
  readonly onPoll?: () => void;
  /** Whether wakes must wait; asked only while one is outstanding. */
  readonly held?: () => boolean;
}

/** How often a held wake asks whether it may go out. */
const HELD_POLL_MS = 250;

/**
 * Serve until input ends (exit 0) or the output fails (exit 1). Wakes are emitted only after
 * `notifications/initialized`, then after every message and every poll. A held wake stays
 * outstanding and goes out soon after it is no longer held.
 */
export function serve(
  options: ServeOptions,
  input: NodeJS.ReadableStream,
  write: LineWriter,
): Promise<number> {
  return new Promise((resolve) => {
    let { initialized } = options;
    let buffer = "";
    let running = false;
    let finished = false;
    const finish = (code: number): void => {
      if (!finished) {
        finished = true;
        clearInterval(timer);
        clearTimeout(release);
        input.removeAllListeners("data");
        // Release stdin so the process can exit once the consumer stops.
        input.pause();
        (input as { destroy?: () => void }).destroy?.();
        resolve(code);
      }
    };
    let release: NodeJS.Timeout | undefined;
    const releaseSoon = (): void => {
      release ??= setTimeout(() => {
        release = undefined;
        const { outstanding } = options.wake;
        if (outstanding === undefined || finished) {
          return;
        }
        // Reading the directory alone keeps a long hold cheap.
        if (outstanding === "ready" && options.held?.() === true) {
          releaseSoon();
          return;
        }
        drain();
        // A wake newer than the held one is checked first.
        if (!finished && options.wake.outstanding === "checking") {
          releaseSoon();
        }
      }, HELD_POLL_MS);
    };
    const drain = (): void => {
      if (running || finished) {
        return;
      }
      running = true;
      try {
        if (!initialized) {
          return;
        }
        options.wake.poll((wake, senders) => {
          if (options.held?.() === true) {
            releaseSoon();
            return false;
          }
          return options.publishWake(() =>
            write(
              `${JSON.stringify(wakeNotification(wakeText(options.listCommand, senders), wake.seq))}\n`,
            ),
          );
        });
      } catch {
        finish(1);
      } finally {
        running = false;
      }
    };
    const timer = setInterval(() => {
      if (buffer === "") {
        options.onPoll?.();
        options.replace?.(initialized);
      }
      drain();
    }, options.pollMs);
    input.setEncoding?.("utf8");
    input.on("data", (chunk: string | Buffer) => {
      buffer += chunk.toString();
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        const message = parseMessage(line);
        if (message !== null) {
          try {
            initialized = handle(write, options.listCommand, message) || initialized;
          } catch {
            finish(1);
            return;
          }
        }
      }
      drain();
    });
    input.once("end", () => finish(0));
    input.once("error", () => finish(1));
  });
}
