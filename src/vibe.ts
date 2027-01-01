// The relay of a Vibe session, built as dist/vibe.js: the command that Vibe's window starts as its app
// server. It starts the real server, passes the bytes of both on unchanged, and gives the session a
// message of its own for each notice of the wake service. All that it does not know it only passes
// on, and it then gives up the wakes of this process. Sign-in data passes through it, so it writes
// nothing anywhere.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { commandEnv, subscribe } from "../extensions/pi-roam/service.ts";

interface Message {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly error?: unknown;
  readonly result?: {
    readonly protocolVersion?: unknown;
    readonly state: { readonly session: { readonly id: string } };
  };
}

const [root, server, conversation, title] = process.argv.slice(2);
if (root === undefined || server === undefined || conversation === undefined) {
  process.stderr.write("coordination-kit: session start starts this for a Vibe session\n");
  process.exit(2);
}
/** The version of Vibe's app-server protocol that this code speaks. */
const PROTOCOL = 1;
const CLEAR = "session/history/clear";
/** The requests after which the window shows the conversation that the answer names. */
const OPENS = new Set([
  "session/start",
  "session/resume",
  "session/continue",
  "session/fork",
  CLEAR,
]);
const PREFIX = "coordination-kit-";
/** How each answer of the server starts. Its other lines are not parsed. */
const ANSWER = /^\{"jsonrpc":"2\.0","id":("[^"]*"|\d+),/u;
const HEAD_BYTES = 80;
const NEWLINE = 10;

// What ends the window closes the input, and the server then saves its session.
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => undefined);
}
process.stdout.on("error", () => undefined);
// For a Vibe that the session's shell starts, the command would name this session.
delete process.env.VIBE_APP_SERVER_CMD;

/** What the window sent before the server's first output, or null after it. */
let early: Buffer[] | null = [];

/** Start the server with ARGS, and with none when it does not know them. */
function serve(args: string[]) {
  const started = spawn(server!, args, { stdio: ["pipe", "pipe", "inherit"] });
  started.stdin.on("error", () => undefined);
  started.stdout.pipe(process.stdout);
  started.stdout.on("data", (bytes: Buffer) => {
    early = null;
    look(() => fromServer(bytes));
  });
  started.on("error", () => process.exit(1));
  started.on("close", (code) => {
    // The exit code of its option parser for a wrong option. Another end is not repeated.
    if (code !== 2 || early === null || args.length === 0) {
      process.exit(code ?? 1);
    }
    child = serve([]);
    for (const bytes of early) {
      child.stdin.write(bytes);
    }
    if (process.stdin.readableEnded) {
      child.stdin.end();
    }
  });
  return started;
}

let connection: { readonly close: () => void } | undefined;
/** The text of the notice that the session did not get yet; a later one covers it. */
let waiting: string | undefined;
/** Whether the wakes of this process ended. */
let ended = false;
let requests = 0;
/** The requests of the window whose answer matters, by ID. */
const asked = new Map<unknown, string>();
/** The launch conversation and those that `/clear` started from it. */
const own = new Set([conversation]);
let open: string | undefined;
/** Whether the window sent no part of a line last. */
let between = true;

const isOwn = (): boolean => open !== undefined && own.has(open);

function disconnect(): void {
  connection?.close();
  connection = undefined;
  waiting = undefined;
}

function look(read: () => void): void {
  if (!ended) {
    try {
      read();
    } catch {
      ended = true;
      disconnect();
    }
  }
}

function request(method: string, params: object): void {
  requests += 1;
  const message = { id: `${PREFIX}${requests}`, jsonrpc: "2.0", method, params };
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

/** Give the session the notice that waits, unless the window is about to show another conversation. */
function deliver(): void {
  if (waiting === undefined || asked.size > 0 || !between || !isOwn()) {
    return;
  }
  const text = waiting;
  waiting = undefined;
  // With a sender it joins a running turn, and `report` says that the sender waits for no answer.
  request("session/turn/enqueue", {
    entries: [{ content: [{ text, type: "text" }], role: "user" }],
    report: true,
    sender: { sessionId: "coordination-kit", title: "Coordination Kit" },
    sessionId: open,
  });
}

/** Hold the connection to the wake service while the window shows the session. */
function connect(): void {
  if (!isOwn()) {
    disconnect();
    return;
  }
  connection ??= subscribe(
    {
      command: [
        process.execPath,
        join(dirname(fileURLToPath(import.meta.url)), "cli.js"),
        "--workspace",
        root!,
        "wake",
        "next",
        "--harness",
        "vibe",
        "--conversation",
        conversation!,
        "--client",
        String(process.pid),
      ],
      cwd: root!,
      env: commandEnv(),
    },
    ({ text }) => {
      waiting = text;
      look(deliver);
    },
  );
}

/** Calls EACH with every whole line of a stream, without its newline. */
function lines(each: (line: Buffer) => void): (bytes: Buffer) => void {
  let rest: Buffer[] = [];
  return (bytes) => {
    let start = 0;
    for (;;) {
      const end = bytes.indexOf(NEWLINE, start);
      if (end < 0) {
        rest.push(bytes.subarray(start));
        return;
      }
      const line = Buffer.concat([...rest, bytes.subarray(start, end)]);
      rest = [];
      start = end + 1;
      each(line);
    }
  };
}

const fromWindow = lines((line) => {
  const { id, method } = JSON.parse(line.toString()) as Message;
  if (typeof method === "string" && (method === "initialize" || OPENS.has(method))) {
    asked.set(id, method);
  }
});

const fromServer = lines((line) => {
  const head = ANSWER.exec(line.subarray(0, HEAD_BYTES).toString("latin1"))?.[1];
  const id = head === undefined ? undefined : (JSON.parse(head) as unknown);
  const method = asked.get(id);
  if (method === undefined && !String(id).startsWith(PREFIX)) {
    return;
  }
  const { error, result } = JSON.parse(line.toString()) as Message;
  asked.delete(id);
  if (method === undefined || method === "initialize") {
    if (error !== undefined || (method !== undefined && result?.protocolVersion !== PROTOCOL)) {
      throw new Error("the wakes end");
    }
    return;
  }
  // A conversation that did not open leaves the one before.
  if (error === undefined) {
    const { id: opened } = result!.state.session;
    if (method === CLEAR && isOwn()) {
      own.add(opened);
    }
    const first = open === undefined;
    open = opened;
    connect();
    if (first && title !== undefined && isOwn()) {
      request("session/rename", { sessionId: open, title });
    }
  }
  deliver();
});

// The option that the window gives its default server.
let child = serve(["--cli-plugins"]);
process.stdin.on("end", () => child.stdin.end());
process.stdin.on("data", (bytes: Buffer) => {
  child.stdin.write(bytes);
  early?.push(bytes);
  between = bytes.at(-1) === NEWLINE;
  look(() => {
    fromWindow(bytes);
    deliver();
  });
});
