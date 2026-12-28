// Command lines for the built CLI: `node dist/cli.js ...` with game-coordinator as the working
// directory. The CLI resolves coordination-kit.json and .coordination-kit/ itself. Test hooks are
// environment overrides, never configuration: CODEX_CONTROL_SOCKET
// replaces the Codex adapter's socket, and PATH supplies fake tools.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { onTestFinished } from "vitest";

import { KIT_ROOT, type Workspace } from "./workspace.ts";

export const CLI = join(KIT_ROOT, "dist", "cli.js");
if (!existsSync(CLI)) {
  throw new Error("dist/cli.js is not built: run npm run build first");
}

/** The least real time any condition wait allows; virtual-time conditions usually end sooner. */
const WAIT_CEILING_MS = 120_000;

export interface Command {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** A command line without configuration or state context. */
export function bare(ws: Workspace, words: string[]): Command {
  return { argv: [process.execPath, CLI, ...words], cwd: ws.coordinator, env: ws.baseEnv() };
}

/** A noun group and its verb with the game's configuration and state context. */
export function projectCommand(ws: Workspace, words: string[]): Command {
  return {
    argv: [process.execPath, CLI, ...words.slice(0, 2), "--project", ws.game, ...words.slice(2)],
    cwd: ws.coordinator,
    env: { ...ws.baseEnv(), COORDINATION_KIT_WORKSPACE: ws.coordinator },
  };
}

/** The connector to the wake service, launched by the Claude session `conversation`. */
export function channel(
  ws: Workspace,
  conversation: string,
  args: string[],
  cli: string = CLI,
): Command {
  return {
    argv: [process.execPath, join(dirname(cli), "connect.js"), ws.coordinator, ...args],
    cwd: ws.coordinator,
    env: {
      ...ws.baseEnv(),
      CLAUDE_CODE_SESSION_ID: conversation,
    },
  };
}

export function execute(
  command: Command,
  options: { input?: string; timeoutMs?: number } = {},
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.argv[0]!, command.argv.slice(1), {
      cwd: command.cwd,
      env: command.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    // A command that should exit gets a generous ceiling; only a hung command reaches it.
    const timer = setTimeout(
      () => child.kill("SIGKILL"),
      Math.max(options.timeoutMs ?? 0, WAIT_CEILING_MS),
    );
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    // A command may exit before reading its input.
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

export interface Resident {
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<Result>;
  /** Poll until the predicate holds; throws with the output on timeout. */
  until(predicate: () => boolean, timeoutMs?: number): Promise<void>;
  /** SIGTERM the process group, then SIGKILL stragglers. */
  stop(): Promise<Result>;
}

/** Start a long-running command (the channel consumer) in its own group. */
export function start(command: Command): Resident {
  const child = spawn(command.argv[0]!, command.argv.slice(1), {
    cwd: command.cwd,
    env: command.env,
    detached: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const done = new Promise<Result>((resolve) =>
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })),
  );
  let finished = false;
  void done.then(() => (finished = true));
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // Group already gone.
    }
  };
  return {
    child,
    done,
    async until(predicate, timeoutMs = WAIT_CEILING_MS) {
      const deadline = Date.now() + Math.max(timeoutMs, WAIT_CEILING_MS);
      while (!predicate()) {
        if (finished || Date.now() > deadline) {
          throw new Error(
            `${finished ? "resident exited" : "timed out"} before condition\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          );
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    async stop() {
      signalGroup("SIGTERM");
      const timer = setTimeout(() => signalGroup("SIGKILL"), 5_000);
      const result = await done;
      clearTimeout(timer);
      // Never leave a child of the group running after a case.
      signalGroup("SIGKILL");
      return result;
    },
  };
}

const services = new WeakSet<Workspace>();

/** The workspace's own wake service, started once and stopped when the test ends. */
export function wakeService(ws: Workspace): void {
  if (services.has(ws)) return;
  services.add(ws);
  const service = start({
    argv: [process.execPath, CLI, "service", "run"],
    cwd: ws.coordinator,
    env: ws.baseEnv(),
  });
  onTestFinished(async () => {
    await service.stop();
  });
}
