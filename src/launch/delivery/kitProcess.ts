// Run the CLI of an installed kit, and say why a child process failed.
import { spawnSync } from "node:child_process";

import { isRecord, isText } from "../../core/validate.ts";
import { Refusal } from "../refusal.ts";
import type { Env, ProcessResult } from "../types.ts";
import type { InstalledCli } from "./installedKits.ts";

/** Run an installed kit CLI with this Node.js. A missing or unsupported install fails the call. */
export function runKit(
  kit: InstalledCli,
  args: string[],
  env: Env | undefined,
  timeout: number,
): ProcessResult {
  if (!("cli" in kit)) {
    throw new Refusal(kit.code, kit.reason);
  }
  return spawnSync(process.execPath, [kit.cli, ...args], {
    encoding: "utf8",
    env,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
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
  return refused || result.stderr?.trim() || result.error?.message || fallback;
}
