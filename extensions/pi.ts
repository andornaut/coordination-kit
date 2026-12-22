// The Pi extension of Coordination Kit, which Pi loads with `--extension`. At each session start it
// starts `harness wakes` for the session and sends each wake to the session as a user message, as
// a follow-up while a turn runs. The session's end closes the relay's input, which ends it. After
// `/new` it names the previous conversation, so the crew session moves to the new one.
import { type ChildProcess, spawn } from "node:child_process";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** The parts of Pi's extension API this extension uses. */
interface Context {
  readonly cwd: string;
  readonly sessionManager: { getSessionId(): string };
  isIdle(): boolean;
}

interface Pi {
  on(
    event: "session_start",
    handler: (
      event: { readonly reason: string; readonly previousSessionFile?: string },
      ctx: Context,
    ) => void,
  ): void;
  on(event: "session_shutdown", handler: () => void): void;
  sendUserMessage(text: string, options?: { readonly deliverAs: "followUp" }): void;
}

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
/** A session file's name ends in `_ID.jsonl`. */
const SESSION_FILE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/u;

export default function coordinationKit(pi: Pi): void {
  let relay: ChildProcess | undefined;
  const stop = (): void => {
    relay?.stdin?.end();
    relay = undefined;
  };
  pi.on("session_start", (event, ctx) => {
    stop();
    const previous =
      event.reason === "new"
        ? SESSION_FILE.exec(basename(event.previousSessionFile ?? ""))?.[1]
        : undefined;
    const args = [
      CLI,
      "harness",
      "wakes",
      "--harness",
      "pi",
      "--conversation",
      ctx.sessionManager.getSessionId(),
      ...(previous === undefined ? [] : ["--from", previous]),
    ];
    const started = spawn(process.execPath, args, {
      cwd: ctx.cwd,
      stdio: ["pipe", "pipe", "ignore"],
    });
    started.on("error", () => undefined);
    createInterface({ input: started.stdout! }).on("line", (line) => {
      let text: unknown;
      try {
        text = (JSON.parse(line) as { text?: unknown }).text;
      } catch {
        return;
      }
      if (typeof text === "string") {
        if (ctx.isIdle()) {
          pi.sendUserMessage(text);
        } else {
          pi.sendUserMessage(text, { deliverAs: "followUp" });
        }
      }
    });
    relay = started;
  });
  pi.on("session_shutdown", stop);
}
