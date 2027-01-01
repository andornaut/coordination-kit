// What Grok Build shows of its conversations: the windows that have one open, by the file that Grok keeps
// of them, and the folder of each saved conversation. No documented command prints either.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { CONVERSATION_ID_PATTERN, isRecord } from "../../core/validate.ts";
import { commandLine, commandLines, optionValue, processIdentity } from "../shared/process.ts";

/** Grok's folder; null without an absolute home. */
export function grokHome(env: NodeJS.ProcessEnv): string | null {
  const home = env.GROK_HOME || (env.HOME && join(env.HOME, ".grok"));
  return home && isAbsolute(home) ? home : null;
}

interface OpenConversation {
  readonly conversation: string;
  /** The process of the window. */
  readonly pid: number;
}

/**
 * The conversations that running windows have open. A window keeps the earlier ones open after `/new`, and
 * one that was killed leaves its rows.
 */
export function openConversations(env: NodeJS.ProcessEnv): OpenConversation[] {
  const home = grokHome(env);
  let rows: unknown;
  try {
    rows = JSON.parse(readFileSync(join(home ?? "", "active_sessions.json"), "utf8"));
  } catch {
    return [];
  }
  return (Array.isArray(rows) ? rows : []).flatMap((row: unknown) => {
    const { pid, pid_start: start, session_id: conversation } = isRecord(row) ? row : {};
    return typeof conversation === "string" &&
      CONVERSATION_ID_PATTERN.test(conversation) &&
      typeof pid === "number" &&
      processIdentity(pid)?.startTime === String(start)
      ? [{ conversation, pid }]
      : [];
  });
}

/** The conversation that the command line ARGV of Grok opened, or null. */
export function grokConversation(argv: readonly string[]): string | null {
  const id = optionValue(argv, "--session-id") ?? optionValue(argv, "--resume");
  return id !== undefined && CONVERSATION_ID_PATTERN.test(id) ? id : null;
}

/** Whether a Grok window runs that opened `conversation`, which it also does while it shows no prompt yet. */
export const grokRunning = (env: NodeJS.ProcessEnv, conversation: string): boolean =>
  openConversations(env).some((open) => open.conversation === conversation) ||
  commandLines("grok").some((argv) => grokConversation(argv) === conversation);

/** Whether the window that was launched with the conversation `launched` has `conversation` open too. */
export const openedBeside = (
  env: NodeJS.ProcessEnv,
  launched: string,
  conversation: string,
): boolean =>
  openConversations(env).some(
    (open) =>
      open.conversation === conversation && grokConversation(commandLine(open.pid)) === launched,
  );

/** Whether Grok has saved `conversation`, which it does when it opens it; null when that cannot be read. */
export function grokExists(env: NodeJS.ProcessEnv, conversation: string): boolean | null {
  const home = grokHome(env);
  if (home === null) {
    return null;
  }
  try {
    statSync(join(home, "agent-host", "sessions", conversation));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}
