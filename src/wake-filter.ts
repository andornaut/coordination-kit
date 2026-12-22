// The stdio filter between a Claude session that launches outside its checkout and its wake channel
// server. The server announces an outstanding wake as soon as it starts, which would start a turn
// before the session moves, with the launch directory's instructions and permissions. The filter
// depends on nothing but the parent's working directory. It keeps running after an install.
import { spawn } from "node:child_process";
import { readlinkSync } from "node:fs";
import { constants } from "node:os";
import { resolve } from "node:path";

import { EXIT_PROBLEMS } from "./command-line.ts";
import { isObject } from "./coordination-cli.ts";
import { groupDirectory } from "./session-plan.ts";

/** The hidden command that runs the filter. It is not in the command table or the help. */
export const WAKE_FILTER = "wake-filter";
const POLL_MS = 250;
const NEWLINE = 10;
const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;

/** The arguments of node that run COMMAND behind the filter of a session launched in LAUNCH-CWD. */
export const wakeFilterArgs = (root: string, launchCwd: string, command: string[]): string[] => [
  resolve(root, "node_modules/@andornaut/workspace-kit/dist/cli.js"),
  WAKE_FILTER,
  launchCwd,
  ...command,
];

function isWake(line: Buffer): boolean {
  try {
    const message: unknown = JSON.parse(line.toString("utf8"));
    return isObject(message) && message.method === "notifications/claude/channel";
  } catch {
    return false;
  }
}

/**
 * Run COMMAND as the parent's MCP server and return its exit code. Its wakes wait, in order, while
 * the parent is in LAUNCH-CWD or its group directory. Every other line passes at once.
 */
export function runWakeFilter([launchCwd, command, ...args]: string[]): Promise<number> {
  if (launchCwd === undefined || command === undefined) {
    throw new Error(`${WAKE_FILTER} needs a launch directory and a command`);
  }
  const parent = process.ppid;
  const holding = new Set([launchCwd, groupDirectory(launchCwd)]);
  // A relayed input ends when this process does, however it ends, so the server never outlives it.
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  let held: Buffer[] = [];
  let timer: NodeJS.Timeout | undefined;
  let rest = Buffer.alloc(0);

  /** Release the held lines unless the parent is still in a holding directory. */
  const settle = (): void => {
    let directory: string;
    try {
      directory = readlinkSync(`/proc/${parent}/cwd`);
      if (process.ppid !== parent) {
        throw new Error("The parent exited");
      }
    } catch {
      held = [];
      clearInterval(timer);
      child.kill();
      return;
    }
    if (holding.has(directory)) {
      timer ??= setInterval(settle, POLL_MS);
      return;
    }
    clearInterval(timer);
    timer = undefined;
    for (const line of held) {
      process.stdout.write(line);
    }
    held = [];
  };
  const pass = (line: Buffer): void => {
    if (isWake(line)) {
      held.push(line);
      settle();
    } else {
      process.stdout.write(line);
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(NEWLINE); end >= 0; end = rest.indexOf(NEWLINE)) {
      const line = rest.subarray(0, end + 1);
      rest = rest.subarray(end + 1);
      pass(line);
    }
  });
  // The server can exit before its input ends, and the session before its output does.
  child.stdin.on("error", () => {});
  process.stdout.on("error", () => child.kill());
  process.stdin.pipe(child.stdin);
  const forwards = SIGNALS.map((signal) => [signal, () => child.kill(signal)] as const);
  for (const [signal, forward] of forwards) {
    process.on(signal, forward);
  }

  return new Promise((done) => {
    const finish = (code: number): void => {
      clearInterval(timer);
      for (const [signal, forward] of forwards) {
        process.off(signal, forward);
      }
      process.stdin.unpipe();
      process.stdin.destroy();
      done(code);
    };
    child.on("error", (error) => {
      if (child.pid === undefined) {
        console.error(`workspace-kit: ${error.message}`);
        finish(EXIT_PROBLEMS);
      }
    });
    // A wake still held is not lost: the next server announces it again.
    child.on("close", (code, signal) => {
      if (rest.length) {
        pass(rest);
      }
      finish(code ?? 128 + constants.signals[signal!]);
    });
  });
}
