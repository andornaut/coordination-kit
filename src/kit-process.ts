// Run the CLI of an installed kit, and say why a child process failed.
import { spawnSync } from "node:child_process";

import type { InstalledCli } from "./installed-kits.ts";
import { Refusal } from "./refusal.ts";
import type { Env, ProcessResult } from "./types.ts";
import { isObject, isText } from "./values.ts";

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

/**
 * ARGS that ask a kit for JSON, whatever its default is, unless they name a format or the command has
 * only one.
 */
export const jsonArgs = (args: string[]): string[] =>
  args.includes("--format") || args[0] === "harness" ? args : ["--format", "json", ...args];

/** The variables that say which conversation runs a command. */
export const IDENTITY_VARIABLES = [
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
  "VIBE_SESSION",
  "WORKSPACE_KIT_MISTRAL_CREW",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_ROAM_SESSION_ID",
];

/** Workspace Kit acts for the workspace, never as the calling conversation. */
export const operatorEnv = (env: Env): Env =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !IDENTITY_VARIABLES.includes(name)));

/** A kit's refusal, the last line on stderr: `{"error": CODE, "reason"?: TEXT, ...subject}`. */
export function kitRefusal(result: ProcessResult): { error: string; reason?: string } | null {
  try {
    const line: unknown = JSON.parse((result.stderr ?? "").trim().split("\n").at(-1) ?? "");
    return isObject(line) && isText(line.error)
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
