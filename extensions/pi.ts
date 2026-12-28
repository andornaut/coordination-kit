// The Pi extension of Coordination Kit, which Pi loads with `--extension`. At each session start it
// connects the session to the wake service and sends each wake to the session as a user message, which
// steers a running turn. The session's end closes the connection. After `/new` it names the
// conversations this Pi process left by `/new`, so the role session moves to the new one.
import { fileURLToPath } from "node:url";

import { commandEnv, subscribe } from "./pi-roam/service.ts";

/** The parts of Pi's extension API this extension uses. */
interface Context {
  readonly cwd: string;
  readonly sessionManager: { getSessionId(): string };
}

interface Pi {
  on(
    event: "session_start",
    handler: (event: { readonly reason: string }, ctx: Context) => void,
  ): void;
  on(event: "session_shutdown", handler: () => void): void;
  sendUserMessage(text: string, options: { readonly deliverAs: "steer" }): void;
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
  let connection: { readonly close: () => void } | undefined;
  const stop = (): void => {
    connection?.close();
    connection = undefined;
  };
  pi.on("session_start", (event, ctx) => {
    stop();
    const id = ctx.sessionManager.getSessionId();
    const from = event.reason === "new" ? state.lineage.filter((each) => each !== id) : [];
    if (event.reason !== "reload" || state.lineage.at(-1) !== id) {
      state.lineage = [...from, id].slice(-LINEAGE_DEPTH);
    }
    connection = subscribe(
      {
        command: [
          process.execPath,
          CLI,
          "wake",
          "next",
          "--harness",
          "pi",
          "--conversation",
          id,
          "--client",
          String(process.pid),
          ...from.flatMap((each) => ["--from", each]),
        ],
        cwd: ctx.cwd,
        env: commandEnv(),
      },
      // Pi ignores the mode when no turn runs and starts one.
      ({ text }) => pi.sendUserMessage(text, { deliverAs: "steer" }),
    );
  });
  pi.on("session_shutdown", stop);
}
