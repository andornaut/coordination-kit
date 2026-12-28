// Runs a command in its own process group for a limited time. The limit, or a signal that ends this
// process, ends the command with every process that it started.
import { spawn } from "node:child_process";

/** How long a command that is stopped may take to end by itself. */
export const GRACE_MS = 10_000;
const POLL_MS = 100;
const FLUSH_MS = 1_000;
/** How much of the end of each output is kept by default. */
const OUTPUT_LENGTH = 10_000;

const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
/** The process groups of the running commands, which a signal to this process does not reach. */
const groups = new Set<number>();
/** Whether a signal ends this process. Then no command returns, so that nothing follows it. */
let interrupted = false;

interface Limits {
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  /** What it reads from stdin, which is empty without it. */
  readonly input?: string;
  /** How long it may run. */
  readonly timeout: number;
  /** How long it may take to end by itself after that. */
  readonly grace: number;
  /** How many characters of the end of each output are kept. */
  readonly keep?: number;
}

interface Ended {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Whether it was ended at its limit. */
  readonly late: boolean;
  readonly stderr: string;
  readonly stdout: string;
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
 * Until the returned function is called, a signal that ends this process first ends every command, so
 * that a lock held for one lasts as long as it does. A second signal does not wait for them.
 */
function endAllOnSignal(grace: number): () => void {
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
 * Run FILE until it exits, for at most `timeout` ms. Then end it with every process that it started,
 * by SIGTERM and after `grace` ms by SIGKILL. A process that it leaves after its own end goes on.
 */
export function runWithin(
  file: string,
  args: string[],
  { cwd, env, grace, input, keep = OUTPUT_LENGTH, timeout }: Limits,
): Promise<Ended> {
  return new Promise((done, fail) => {
    if (interrupted) {
      return;
    }
    // Its own process group, which a signal reaches as a whole.
    const child = spawn(file, args, {
      cwd,
      detached: true,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // It may end without reading its input.
    child.stdin.on("error", () => {}).end(input);
    const release = endAllOnSignal(grace);
    const group = child.pid;
    if (group !== undefined) {
      groups.add(group);
    }
    const printed = { stderr: "", stdout: "" };
    for (const name of ["stderr", "stdout"] as const) {
      child[name].setEncoding("utf8").on("data", (chunk: string) => {
        printed[name] = (printed[name] + chunk).slice(-keep);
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
      done({ ...printed, late, signal: child.signalCode, status });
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
