// The Pi extension of Coordination Kit, which Pi loads with `--extension`. At each session start it
// connects the session to the wake service and sends each wake to the session as a user message, which
// steers a running turn. The session's end closes the connection. After `/new` it names the
// conversations this Pi process left by `/new`, so the role session moves to the new one, and gives
// that one the model and effort that the kit has configured and the name of the earlier one. After a
// `/resume` of one of them the session moves back.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

import { commandEnv, subscribe } from "./pi-roam/service.ts";

/** The parts of Pi's extension API this extension uses. */
interface Context {
  readonly cwd: string;
  /** False while a turn, a compaction or a move in the session tree runs. */
  isIdle(): boolean;
  readonly modelRegistry: {
    getAll(): readonly unknown[];
    getProviderAuthStatus(provider: string): { readonly configured: boolean };
  };
  readonly sessionManager: { getSessionId(): string };
  readonly ui: { notify(message: string, type: "warning"): void };
}

interface Pi {
  on(
    event: "session_start",
    handler: (event: { readonly reason: string }, ctx: Context) => Promise<void> | void,
  ): void;
  on(event: "session_before_compact", handler: (event: { readonly reason: string }) => void): void;
  on(event: "agent_start" | "session_before_tree" | "session_shutdown", handler: () => void): void;
  /** False when the provider of MODEL has no credentials. */
  setModel(model: unknown): Promise<boolean>;
  setThinkingLevel(level: string): void;
  getSessionName(): string | undefined;
  setSessionName(name: string): void;
  sendUserMessage(text: string, options: { readonly deliverAs: "steer" }): void;
}

/** What Pi's own package gives an extension: the resolution of `--model`. */
interface PiPackage {
  resolveCliModel(options: {
    readonly cliModel: string;
    readonly cliThinking: string | undefined;
    readonly modelRuntime: {
      getModels(): readonly unknown[];
      hasConfiguredAuth(provider: string): boolean;
    };
  }): { readonly model?: unknown; readonly thinkingLevel?: string; readonly error?: string };
}

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const ASK_MS = 10_000;
const HELD_MS = 500;
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
/** As many conversations as the registry keeps in a clear chain. */
const LINEAGE_DEPTH = 16;

/**
 * The conversations this Pi process went through by `/new` since it started, resumed or forked,
 * the current one last, and the name of the last one that ended. Pi calls the factory again for each
 * session; both live on the process.
 */
const state = ((
  globalThis as Record<symbol, { lineage: string[]; name?: string | undefined } | undefined>
)[Symbol.for("andornaut.coordination-kit.pi")] ??= { lineage: [] });

/** Ask the kit for the model and effort of a new conversation, with the arguments of `wake next`. */
function configured(
  [program, ...args]: readonly string[],
  cwd: string,
): Promise<{ readonly effort?: string; readonly model?: string }> {
  return new Promise((done, fail) => {
    const options = { cwd, env: commandEnv(), timeout: ASK_MS };
    const child = execFile(program!, args, options, (error, stdout, stderr) => {
      try {
        if (error) {
          throw new Error(stderr.trim() || error.message);
        }
        done(JSON.parse(stdout) as object);
      } catch (cause) {
        fail(cause as Error);
      }
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(`${JSON.stringify({ event: "model", id: "", state: null })}\n`);
  });
}

/** Give the conversation of CTX, which `/new` started, the model and effort of a new session. */
async function setConfigured(pi: Pi, ctx: Context, command: readonly string[]): Promise<void> {
  try {
    const { effort, model } = await configured(command, ctx.cwd);
    let level = effort;
    if (model !== undefined) {
      // Only Pi has this package, and only a configured model needs it.
      // eslint-disable-next-line no-restricted-syntax
      const { resolveCliModel } = (await import(PI_PACKAGE)) as PiPackage;
      const { modelRegistry } = ctx;
      const found = resolveCliModel({
        cliModel: model,
        cliThinking: effort,
        modelRuntime: {
          getModels: () => modelRegistry.getAll(),
          hasConfiguredAuth: (provider) => modelRegistry.getProviderAuthStatus(provider).configured,
        },
      });
      if (found.model === undefined) {
        throw new Error(found.error ?? `there is no model ${model}`);
      }
      if (!(await pi.setModel(found.model))) {
        throw new Error(`the provider of ${model} has no credentials`);
      }
      level ??= found.thinkingLevel;
    }
    if (level !== undefined) {
      pi.setThinkingLevel(level);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(
      `coordination-kit: the configured model and effort were not set: ${reason}`,
      "warning",
    );
  }
}

export default function coordinationKit(pi: Pi): void {
  let connection: { readonly close: () => void } | undefined;
  let ended = false;
  /** Whether what runs, if anything does, is one that Pi refuses user messages in, without a word to the sender. */
  let refusing = false;
  const deliver = (ctx: Context, text: string): void => {
    if (ended) {
      return;
    }
    if (refusing && !ctx.isIdle()) {
      setTimeout(deliver, HELD_MS, ctx, text).unref();
      return;
    }
    // Pi ignores the mode when no turn runs and starts one.
    pi.sendUserMessage(text, { deliverAs: "steer" });
  };
  const stop = (): void => {
    connection?.close();
    connection = undefined;
  };
  pi.on("session_start", async (event, ctx) => {
    stop();
    ended = false;
    const id = ctx.sessionManager.getSessionId();
    // Every program that Pi starts gets it, also the shell of a Vibe that runs Pi's model and the commands of
    // subagents. Pi's own PI_SESSION_ID reaches only bash commands, and in a subagent it is the subagent's.
    process.env.COORDINATION_KIT_PI_SESSION_ID = id;
    const fresh = event.reason === "new";
    // A `/resume` of a conversation that this process left by `/new` brings the session back to it.
    const back = event.reason === "resume" && state.lineage.includes(id);
    const from = fresh || back ? state.lineage.filter((each) => each !== id) : [];
    if (event.reason !== "reload" || state.lineage.at(-1) !== id) {
      state.lineage = [...from, id].slice(-LINEAGE_DEPTH);
    }
    const command = [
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
    ];
    if (fresh && from.length > 0) {
      if (state.name !== undefined && pi.getSessionName() === undefined) {
        pi.setSessionName(state.name);
      }
      // Before the connection, whose first wake starts a turn.
      await setConfigured(pi, ctx, command);
      if (ended) {
        return;
      }
    }
    connection = subscribe({ command, cwd: ctx.cwd, env: commandEnv() }, ({ text }) =>
      deliver(ctx, text),
    );
  });
  pi.on("session_before_compact", ({ reason }) => {
    // Pi takes messages during a compaction of its own.
    refusing = reason === "manual";
  });
  pi.on("session_before_tree", () => {
    refusing = true;
  });
  pi.on("agent_start", () => {
    refusing = false;
  });
  pi.on("session_shutdown", () => {
    ended = true;
    state.name = pi.getSessionName();
    stop();
  });
}
