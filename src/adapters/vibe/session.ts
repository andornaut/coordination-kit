// What Vibe shows of a conversation: the command line of its interface, which names the one that it
// opened, and the `meta.json` that it keeps for each saved one. Vibe has no command that prints
// either.
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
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
    accessSync(saved, constants.R_OK | constants.X_OK);
    return existsSync(join(saved, conversation, "meta.json"));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/** The conversation that a `/clear` of `conversation` started, by its file in `saved`, or null. */
function clearedInto(saved: string, conversation: string): string | null {
  try {
    const meta: unknown = JSON.parse(readFileSync(join(saved, conversation, "meta.json"), "utf8"));
    const next = isRecord(meta) ? meta.cleared_into : null;
    return typeof next === "string" && CONVERSATION_ID_PATTERN.test(next) ? next : null;
  } catch {
    // Vibe has not saved it.
    return null;
  }
}

/**
 * The conversations that `/clear` started from `conversation`, one after the other, at most
 * `depth`. Vibe notes the next one in the `cleared_into` of each, and removes that when the earlier
 * one goes on.
 */
export function vibeClears(env: NodeJS.ProcessEnv, conversation: string, depth: number): string[] {
  const saved = savedDir(env);
  const chain = [conversation];
  let next = saved === null ? null : clearedInto(saved, conversation);
  while (next !== null && chain.length <= depth && !chain.includes(next)) {
    chain.push(next);
    next = clearedInto(saved!, next);
  }
  return chain.slice(1);
}
