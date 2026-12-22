// The Pi extension of Coordination Kit, which Pi loads with `--extension`. At each session start it
// starts `harness wakes` for the session and sends each wake to the session as a user message, as
// a follow-up while a turn runs. The session's end closes the relay's input, which ends it. After
// `/new` it names the conversations this Pi process left by `/new`, so the crew session moves to the
// new one.
import { type ChildProcess, spawn } from "node:child_process";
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
    handler: (event: { readonly reason: string }, ctx: Context) => void,
  ): void;
  on(event: "session_shutdown", handler: () => void): void;
  sendUserMessage(text: string, options?: { readonly deliverAs: "followUp" }): void;
}

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
/** As many conversations as the registry keeps in a clear chain. */
const LINEAGE_DEPTH = 16;

/**
 * The conversations this Pi process went through by `/new` since it started, resumed or forked,
 * the current one last. Pi calls the factory again for each session; the list lives on the process.
 */
const state = ((globalThis as Record<symbol, { lineage: string[] } | undefined>)[
  Symbol.for("andornaut.coordination-kit.pi")
] ??= { lineage: [] });

export default function coordinationKit(pi: Pi): void {
  let relay: ChildProcess | undefined;
  const stop = (): void => {
    relay?.stdin?.end();
    relay = undefined;
  };
  pi.on("session_start", (event, ctx) => {
    stop();
    const id = ctx.sessionManager.getSessionId();
    const from = event.reason === "new" ? state.lineage.filter((each) => each !== id) : [];
    if (event.reason !== "reload" || state.lineage.at(-1) !== id) {
      state.lineage = [...from, id].slice(-LINEAGE_DEPTH);
    }
    const args = [
      CLI,
      "harness",
      "wakes",
      "--harness",
      "pi",
      "--conversation",
      id,
      ...from.flatMap((each) => ["--from", each]),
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
