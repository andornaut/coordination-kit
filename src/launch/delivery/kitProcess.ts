// Run the CLI of an installed kit, and say why a child process failed.
import { execFile, spawnSync } from "node:child_process";

import { isRecord, isText } from "../../core/validate.ts";
import { Refusal } from "../refusal.ts";
import type { Env, ProcessResult } from "../types.ts";
import type { InstalledCli } from "./installedKits.ts";

const MAX_OUTPUT = 16 * 1024 * 1024;

/** The CLI file of KIT. A missing or unsupported install fails the call. */
function cliOf(kit: InstalledCli): string {
  if (!("cli" in kit)) {
    throw new Refusal(kit.code, kit.reason);
  }
  return kit.cli;
}

/** Run an installed kit CLI with this Node.js. */
export function runKit(
  kit: InstalledCli,
  args: string[],
  env: Env | undefined,
  timeout: number,
): ProcessResult {
  return spawnSync(process.execPath, [cliOf(kit), ...args], {
    encoding: "utf8",
    env,
    maxBuffer: MAX_OUTPUT,
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
}

/** As runKit, without blocking this process. */
export function runKitAsync(
  kit: InstalledCli,
  args: string[],
  env: Env,
  timeout: number,
): Promise<ProcessResult> {
  const argv = [cliOf(kit), ...args];
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      argv,
      { encoding: "utf8", env, maxBuffer: MAX_OUTPUT, timeout },
      (error, stdout, stderr) => {
        // An exit code is a number; a kill or a failed spawn is an error.
        const exited = typeof error?.code === "number";
        resolve({
          status: exited ? Number(error.code) : error ? null : 0,
          stdout,
          stderr,
          ...(error?.killed
            ? { error: new Error(`no answer within ${timeout} ms`) }
            : error && !exited
              ? { error }
              : {}),
        });
      },
    );
    child.stdin?.end();
  });
}

/** A kit's refusal, the last line on stderr: `{"error": CODE, "reason"?: TEXT, ...subject}`. */
export function kitRefusal(result: ProcessResult): { error: string; reason?: string } | null {
  try {
    const line: unknown = JSON.parse((result.stderr ?? "").trim().split("\n").at(-1) ?? "");
    return isRecord(line) && isText(line.error)
      ? { error: line.error, ...(isText(line.reason) ? { reason: line.reason } : {}) }
      : null;
  } catch {
    return null;
  }
}

/**
 * Why a child process failed: its refusal or its stderr, else its spawn error, else FALLBACK, which
 * defaults to `exit STATUS`.
 */
export function processFailure(result: ProcessResult, fallback = `exit ${result.status}`): string {
  const { error, reason } = kitRefusal(result) ?? {};
  const refused = reason && error ? `${reason} (${error})` : error;
  const { code, path } = (result.error ?? {}) as NodeJS.ErrnoException;
  const missing = code === "ENOENT" && path ? `${path} is not installed, or not on PATH` : "";
  return refused || result.stderr?.trim() || missing || result.error?.message || fallback;
}
