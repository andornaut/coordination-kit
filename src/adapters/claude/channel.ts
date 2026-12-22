// Wake server: a stdio MCP server started by the recipient Claude session itself. It answers
// the MCP handshake and, after `notifications/initialized`, emits one notification per increase of
// the conversation's wake file seq. A wake names the senders only: the recipient pulls its messages.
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

/** Answer requests; returns true once the client reports initialization. */
function handle(write: LineWriter, inbox: string, message: Message): boolean {
  if (!Object.hasOwn(message, "id")) {
    return message.method === "notifications/initialized";
  }
  const { id, method, params } = message;
  let reply: Json;
  if (method === "initialize") {
    reply = { id, jsonrpc: "2.0", result: initializeResult(params, inbox) };
  } else if (method === "ping") {
    reply = { id, jsonrpc: "2.0", result: {} };
  } else {
    reply = { error: { code: -32601, message: "method not found" }, id, jsonrpc: "2.0" };
  }
  write(`${JSON.stringify(reply)}\n`);
  return false;
}

interface ServeOptions {
  /** The exact `msg inbox` command the handshake and each wake name. */
  readonly inbox: string;
  readonly pollMs: number;
  /** Polled after every message and every poll; each seq increase emits one notification. */
  readonly wake?: WakeWatcher;
  /** Run a pending notification under the workspace wake lease when one is configured. */
  readonly publishWake?: (publish: () => void) => boolean;
  /** Whether the client completed the handshake with the server this one replaced. */
  readonly initialized?: boolean;
  /** Called on every timed poll that holds no partial input; may replace the process. */
  readonly replace?: (initialized: boolean) => void;
}

/**
 * Serve until input ends (exit 0) or the output fails (exit 1). Wakes are emitted only after
 * `notifications/initialized`, then after every message and every poll.
 */
export function serve(
  options: ServeOptions,
  input: NodeJS.ReadableStream,
  write: LineWriter,
): Promise<number> {
  return new Promise((resolve) => {
    let initialized = options.initialized ?? false;
    let buffer = "";
    let running = false;
    let finished = false;
    const finish = (code: number): void => {
      if (!finished) {
        finished = true;
        clearInterval(timer);
        input.removeAllListeners("data");
        // Release stdin so the process can exit once the consumer stops.
        input.pause();
        (input as { destroy?: () => void }).destroy?.();
        resolve(code);
      }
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
        options.wake?.poll((wake, senders) => {
          const publish = () =>
            write(
              `${JSON.stringify(wakeNotification(wakeText(options.inbox, senders), wake.seq))}\n`,
            );
          if (options.publishWake !== undefined) {
            return options.publishWake(publish);
          }
          publish();
          return true;
        });
      } catch {
        finish(1);
      } finally {
        running = false;
      }
    };
    const timer = setInterval(() => {
      if (buffer === "") {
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
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof message === "object" && message !== null && !Array.isArray(message)) {
          try {
            initialized = handle(write, options.inbox, message as Message) || initialized;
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
