// What Vibe shows of a conversation: the command line of its interface, which names the one that it
// opened, and the `meta.json` that it keeps for each saved one. Vibe has no command that prints
// either.
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { CONVERSATION_ID_PATTERN, isRecord } from "../../core/validate.ts";
import { commandLines, optionValue } from "../shared/process.ts";

/** The conversation that the command line ARGV of Vibe opened, or null. */
export function vibeConversation(argv: readonly string[]): string | null {
  const fresh = optionValue(argv, "--session-id");
  const resumed = optionValue(argv, "--resume");
  const id = fresh ?? resumed;
  return (fresh && resumed) || !id || !CONVERSATION_ID_PATTERN.test(id) ? null : id;
}

/** Whether a Vibe interface runs that opened `conversation`. */
export const vibeRunning = (conversation: string): boolean =>
  commandLines("vibe-rs").some((argv) => vibeConversation(argv) === conversation);

/** Where Vibe saves its conversations by default; null without an absolute home. */
function savedDir(env: NodeJS.ProcessEnv): string | null {
  const home = env.VIBE_HOME || (env.HOME && join(env.HOME, ".vibe"));
  return home && isAbsolute(home) ? join(home, "logs", "session", "unified") : null;
}

/**
 * Whether Vibe has saved `conversation`, which it does at its first turn; null when that cannot be
 * read. Vibe resumes only a saved one, and takes a chosen ID only for one that is not.
 */
export function vibeExists(env: NodeJS.ProcessEnv, conversation: string): boolean | null {
  const saved = savedDir(env);
  if (saved === null) {
    return null;
  }
  try {
    statSync(join(saved, conversation, "meta.json"));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/** What Vibe keeps about `conversation` in `saved`; empty when it has not saved it. */
function savedMeta(saved: string, conversation: string): Record<string, unknown> {
  try {
    const meta: unknown = JSON.parse(readFileSync(join(saved, conversation, "meta.json"), "utf8"));
    return isRecord(meta) ? meta : {};
  } catch {
    return {};
  }
}

/** The folder that Vibe runs the commands of `conversation` in, when it no longer exists, else null. */
export function vibeLostFolder(env: NodeJS.ProcessEnv, conversation: string): string | null {
  const saved = savedDir(env);
  const environment = saved === null ? null : savedMeta(saved, conversation).environment;
  const folder = isRecord(environment) ? environment.working_directory : null;
  return typeof folder === "string" && isAbsolute(folder) && !existsSync(folder) ? folder : null;
}

/** The conversation that a `/clear` of `conversation` started, by its file in `saved`, or null. */
function clearedInto(saved: string, conversation: string): string | null {
  const next = savedMeta(saved, conversation).cleared_into;
  return typeof next === "string" && CONVERSATION_ID_PATTERN.test(next) ? next : null;
}

/**
 * The conversations that `/clear` started from `conversation`, one after the other, up to the last.
 * Vibe notes the next one in the `cleared_into` of each, and removes that when the earlier one goes on.
 */
export function vibeClears(env: NodeJS.ProcessEnv, conversation: string): string[] {
  const saved = savedDir(env);
  const chain = [conversation];
  let next = saved === null ? null : clearedInto(saved, conversation);
  while (next !== null && !chain.includes(next)) {
    chain.push(next);
    next = clearedInto(saved!, next);
  }
  return chain.slice(1);
}
