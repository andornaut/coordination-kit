// Before a launch, update the harnesses whose sessions it starts. A failure, as without a network,
// is a warning, and the installed version starts.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { withoutCaller } from "../../adapters/shared/caller.ts";
import { userStateDirectory } from "../../core/configuration/findWorkspace.ts";
import { errorMessage } from "../../core/errors.ts";
import { holdLockAsync, LockBusy, type LockHandle } from "../../core/files/lock.ts";
import type { Harness } from "../../registry/schema.ts";
import { codexBusy } from "../codex/thread.ts";
import type { SessionList } from "../coordination.ts";
import { type Problem, problem } from "../problems.ts";
import type { Env, Ports, WorkspaceSettings } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

/** Enough for a slow download, because an installer that is killed can leave a broken harness. */
const TIMEOUT_MS = 5 * 60_000;
/** How long an update that is stopped may take to end by itself. */
const GRACE_MS = 10_000;
const POLL_MS = 100;
const FLUSH_MS = 1_000;
/** How much of the end of its output is kept. */
const OUTPUT_LENGTH = 10_000;

/** Pi Roam is absent: its sessions run in a server, whose restart would interrupt all of them. */
const COMMANDS: { readonly [Name in Harness]?: readonly [string, ...string[]] } = {
  claude: ["claude", "update"],
  codex: ["codex", "update"],
  pi: ["pi", "update", "--self"],
  vibe: ["uv", "tool", "upgrade", "mistral-vibe"],
};

const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
/** The process groups of the running updates, which a signal to this process does not reach. */
const groups = new Set<number>();
/** Whether a signal ends this process. Then no update returns, so that nothing launches after it. */
let interrupted = false;

interface Ended {
  readonly status: number | null;
  readonly late: boolean;
  /** What it printed to stderr, else to stdout. */
  readonly said: string;
}

function killGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal);
  } catch {
    // Every process of the group ended.
  }
}

/**
 * End GROUP by SIGTERM, and after GRACE ms, or once HURRIED says so, by SIGKILL.
 */
async function endGroup(group: number, grace: number, hurried = () => false): Promise<void> {
  killGroup(group, "SIGTERM");
  const end = Date.now() + grace;
  while (groupRuns(group) && Date.now() < end && !hurried()) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((done) => {
      setTimeout(done, POLL_MS);
    });
  }
  killGroup(group, "SIGKILL");
}

/**
 * Until the returned function is called, a signal that ends this process first ends every update, so
 * that their locks last as long as they do. A second signal does not wait for them.
 */
function endUpdatesOnSignal(grace: number): () => void {
  let hurry = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (interrupted) {
      hurry = true;
      return;
    }
    interrupted = true;
    void Promise.all([...groups].map((group) => endGroup(group, grace, () => hurry))).then(() => {
      SIGNALS.forEach((name) => process.removeAllListeners(name));
      process.kill(process.pid, signal);
    });
  };
  SIGNALS.forEach((name) => process.on(name, onSignal));
  return () => {
    if (!interrupted) {
      SIGNALS.forEach((name) => process.off(name, onSignal));
    }
  };
}

/**
 * Run FILE until it exits, for at most TIMEOUT ms. Then end it with every process that it started, by
 * SIGTERM and after GRACE ms by SIGKILL. A process that it leaves after its own end goes on.
 */
function runWithin(
  file: string,
  args: string[],
  env: Env,
  timeout: number,
  grace: number,
): Promise<Ended> {
  return new Promise((done, fail) => {
    if (interrupted) {
      return;
    }
    // Its own process group, which a signal reaches as a whole.
    const child = spawn(file, args, {
      detached: true,
      env: withoutCaller(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const release = endUpdatesOnSignal(grace);
    const group = child.pid;
    if (group !== undefined) {
      groups.add(group);
    }
    const printed = { stderr: "", stdout: "" };
    for (const name of ["stderr", "stdout"] as const) {
      child[name].setEncoding("utf8").on("data", (chunk: string) => {
        printed[name] = (printed[name] + chunk).slice(-OUTPUT_LENGTH);
      });
    }
    let late = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (status: number | null) => {
      timers.forEach((timer) => clearTimeout(timer));
      // A process that it left can hold them open.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      if (interrupted) {
        return;
      }
      groups.delete(group!);
      release();
      done({ late, said: printed.stderr.trim() || printed.stdout.trim(), status });
    };
    child.once("error", (error) => {
      timers.forEach((timer) => clearTimeout(timer));
      if (!interrupted) {
        release();
        fail(error);
      }
    });
    child.once("exit", (status) => {
      if (!late) {
        // What it leaves goes on, also after a signal.
        groups.delete(group!);
        // What it printed last can still be on its way.
        timers.push(setTimeout(finish, FLUSH_MS, status));
      }
    });
    child.once("close", (status) => {
      if (!late) {
        finish(status);
      }
    });
    timers.push(
      setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) {
          return;
        }
        late = true;
        void endGroup(group!, grace).then(() => finish(null));
      }, timeout),
    );
  });
}

/** Whether a process of the group GROUP runs. */
function groupRuns(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run the update of HARNESS, or throw with the last line that it printed. */
export async function updateHarness(
  harness: Harness,
  env: Env,
  timeout = TIMEOUT_MS,
  grace = GRACE_MS,
): Promise<void> {
  const [file, ...args] = COMMANDS[harness]!;
  const command = [file, ...args].join(" ");
  const { late, said, status } = await runWithin(file, args, env, timeout, grace).catch(
    (error: unknown) => {
      throw new Error(`${command}: ${errorMessage(error)}`, { cause: error });
    },
  );
  if (late) {
    throw new Error(`${command}: stopped after ${timeout / 1000} s`);
  }
  if (status !== 0) {
    throw new Error(`${command}: ${said.split("\n").at(-1) || `ended with status ${status}`}`);
  }
}

/**
 * The user's lock for the update of HARNESS: two installers at once can break it. WAITS is called
 * when another update has it.
 */
async function holdUpdate(harness: Harness, waits: () => void): Promise<LockHandle> {
  const directory = userStateDirectory();
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const path = join(directory, `update-${harness}.lock`);
  try {
    return await holdLockAsync(path, { nonBlocking: true });
  } catch (error) {
    if (!(error instanceof LockBusy)) {
      throw error;
    }
  }
  waits();
  return holdLockAsync(path, { timeoutSeconds: TIMEOUT_MS / 1000 });
}

/**
 * Update each of HARNESSES at once, unless the user turned it off. Refuses first when another command is
 * changing sessions, as the launch that follows would.
 */
export async function updateHarnesses(
  ports: Ports,
  { autoUpdate }: WorkspaceSettings,
  sessionList: SessionList,
  harnesses: Iterable<Harness>,
): Promise<Problem[]> {
  const known = autoUpdate ? [...new Set(harnesses)].filter((name) => name in COMMANDS) : [];
  if (known.length === 0) {
    return [];
  }
  await withWorkspaceLifecycle(workspaceLayout(sessionList), async () => undefined);
  const { codexControlSocket } = sessionList;
  const update = async (harness: Harness): Promise<Problem[]> => {
    let lock: LockHandle | undefined;
    try {
      lock = await holdUpdate(harness, () =>
        ports.notice?.(`waiting for another command that updates ${harness}`),
      );
      // The update restarts the app server, which would end the turns in it.
      if (harness === "codex" && (await (ports.codexBusy ?? codexBusy)(codexControlSocket))) {
        return [];
      }
      // A download can take minutes, and an installer that is interrupted can leave a broken harness.
      ports.notice?.(`updating ${harness}`);
      await (ports.updateHarness ?? updateHarness)(harness, ports.env ?? process.env);
      return [];
    } catch (error) {
      return [problem("harness-not-updated", `not updated: ${errorMessage(error)}`, harness)];
    } finally {
      lock?.release();
    }
  };
  return (await Promise.all(known.map(update))).flat();
}
