// The connector of a Claude session: the stdio MCP server that Claude starts for its channel, built
// as dist/connect.js. It holds the session's connection to the wake service and passes each notice
// on as a channel notification. It has no logic of its own, since it runs the code that Claude
// started for as long as the session lives.
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { commandEnv, type Notice, subscribe } from "../extensions/pi-roam/service.ts";
import { initializeResult, wakeNotification } from "./adapters/claude/protocol.ts";
import { command } from "./core/cli/command.ts";

const [root, ...options] = process.argv.slice(2);
const conversation = process.env.CLAUDE_CODE_SESSION_ID;
if (root === undefined || !conversation) {
  process.stderr.write("coordination-kit: Claude Code starts this for a session of a workspace\n");
  process.exit(2);
}
const cli = join(dirname(fileURLToPath(import.meta.url)), "cli.js");
const listCommand = command(cli, root, "msg list");

const send = (message: object): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
process.stdout.on("error", () => process.exit(1));

/** The notice that came before the client was ready; a later one covers it. */
let early: Notice | undefined;
let ready = false;
const notify = (notice: Notice): void => {
  if (ready) {
    send(wakeNotification(notice.text, notice.seq));
  } else {
    early = notice;
  }
};

const { close } = subscribe(
  {
    command: [
      process.execPath,
      cli,
      "--workspace",
      root,
      "wake",
      "next",
      "--harness",
      "claude",
      "--conversation",
      conversation,
      "--client",
      String(process.pid),
      ...options,
    ],
    cwd: root,
    env: commandEnv(),
  },
  notify,
);

const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  let message: { id?: unknown; method?: unknown; params?: unknown };
  try {
    message = JSON.parse(line) as typeof message;
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) {
    if (method === "notifications/initialized") {
      ready = true;
      if (early !== undefined) {
        notify(early);
        early = undefined;
      }
    }
  } else if (method === "initialize") {
    send({ id, jsonrpc: "2.0", result: initializeResult(params, listCommand) });
  } else if (method === "ping") {
    send({ id, jsonrpc: "2.0", result: {} });
  } else {
    send({ error: { code: -32601, message: "method not found" }, id, jsonrpc: "2.0" });
  }
});
input.on("close", close);
