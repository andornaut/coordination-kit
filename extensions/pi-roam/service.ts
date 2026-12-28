// The wire protocol of the wake service, and its client. The service runs a command that the client
// names when the client connects, when one of the files that the command names changes, and when the
// client leaves, and passes on the notices that the command prints. It knows nothing of sessions,
// messages or stores, so those change without it.
//
// Each side sends JSON objects, one per line. PROTOCOLS numbers these frames and what the command
// reads and prints, apart from the version of the kit. Any change to them, however small, is a new
// number: docs/reference/service.md describes each one, and service.test.ts fixes its bytes.
//
// It imports only node: builtins, because Pi and Pi Roam load it as source.
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

/** The protocols that this code speaks, as a client and as a service. */
export const PROTOCOLS: readonly number[] = [1];

/** The first line that the service sends on each connection, whatever its protocols. */
export interface Greeting {
  readonly service: "coordination-kit";
  readonly version: string;
  readonly protocols: readonly number[];
}

/** What the service runs for a client. */
export interface Subscription {
  /** The program and its arguments. It gets no environment but `env`. */
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface Notice {
  readonly seq: number;
  readonly text: string;
}

/** What the service answers to a `status` request. */
export interface ServiceStatus {
  readonly pid: number;
  readonly startedAt: string;
  readonly subscriptions: number;
}

/** Maximum UTF-8 bytes per socket line, excluding the newline. */
export const MAX_LINE = 1024 * 1024;

type Json = Record<string, unknown>;

/** Close the socket on an oversized line or anything other than a JSON object. */
export function readLines(socket: Socket, line: (value: Json) => void): void {
  const parts: Buffer[] = [];
  let bytes = 0;
  socket.on("data", (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      bytes += part.length;
      if (bytes > MAX_LINE) {
        socket.destroy();
        return;
      }
      parts.push(part);
      if (newline < 0) {
        return;
      }
      const text = Buffer.concat(parts, bytes).toString("utf8");
      parts.length = 0;
      bytes = 0;
      start = newline + 1;
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        value = null;
      }
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        socket.destroy();
        return;
      }
      line(value as Json);
      if (socket.destroyed) {
        return;
      }
    }
  });
}

/**
 * The socket of the user's service. On macOS its folder follows no XDG variable, because launchd starts
 * the service without those of a shell.
 */
export function servicePath(env: NodeJS.ProcessEnv = process.env): string {
  const folder =
    process.platform === "darwin"
      ? join(homedir(), ".local", "state")
      : env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}`;
  return env.COORDINATION_KIT_SERVICE_SOCKET || join(folder, "coordination-kit", "service.sock");
}

/** Pass only the paths and locale needed by the command. */
const PASSED = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "COORDINATION_KIT_WORKSPACE",
  "HOME",
  "LANG",
  "PATH",
  "TMUX_TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_STATE_HOME",
];

export function commandEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(
    PASSED.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])),
  );
}

/** The highest protocol that GREETING and this code share, null for none or no greeting. */
export function commonProtocol(greeting: Json): number | null {
  const offered: unknown[] = Array.isArray(greeting.protocols) ? greeting.protocols : [];
  const common = PROTOCOLS.filter((protocol) => offered.includes(protocol));
  return greeting.service !== "coordination-kit" || common.length === 0
    ? null
    : Math.max(...common);
}

const RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/**
 * Keep SUBSCRIPTION at the service, connecting again whenever the connection ends, and call NOTICE
 * for each notice. Messages wait in the store meanwhile. `close` ends it.
 */
export function subscribe(
  subscription: Subscription,
  notice: (notice: Notice) => void,
  { path = servicePath(), retryMs = RETRY_MS } = {},
): { readonly close: () => void } {
  let closed = false;
  let delay = retryMs;
  let socket: Socket;
  let timer: NodeJS.Timeout | undefined;
  const open = (): void => {
    let greeted = false;
    socket = connect(path);
    const own = socket;
    readLines(own, (value) => {
      if (!greeted) {
        greeted = true;
        const protocol = commonProtocol(value);
        if (protocol === null) {
          own.destroy();
          return;
        }
        delay = retryMs;
        own.write(`${JSON.stringify({ protocol, subscribe: subscription })}\n`);
        return;
      }
      const { seq, text } = value;
      if (!closed && Number.isSafeInteger(seq) && typeof text === "string") {
        notice({ seq: seq as number, text });
      }
    });
    own.on("error", () => undefined);
    own.on("close", () => {
      if (!closed) {
        timer = setTimeout(open, delay);
        delay = Math.min(RETRY_MAX_MS, delay * 2);
      }
    });
  };
  open();
  return {
    close: () => {
      closed = true;
      clearTimeout(timer);
      socket.end();
    },
  };
}
