// The spawn lineage a Codex rollout carries. Codex writes each thread to
// `<sessions>/YYYY/MM/DD/rollout-<local time>-<thread ID>.jsonl`, dated in local time, and opens it
// with one `session_meta` record. A child thread's record names the thread that spawned it in
// `source.subagent.thread_spawn.parent_thread_id`. Thread IDs are UUIDv7, so the creation time in
// the ID bounds the dated directory to the UTC day and the days either side of it.
import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { CONVERSATION_ID_PATTERN, isRecord } from "../../core/validate.ts";

/** The most bytes read for the opening `session_meta` line. */
const META_LIMIT = 1024 * 1024;
/** The most spawn generations walked from a child to its root. */
export const MAX_SPAWN_DEPTH = 8;

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * `$CODEX_HOME/sessions`, else `$HOME/.codex/sessions`; null when the chosen variable is unset or
 * not an absolute path.
 */
export function codexSessionsDir(env: NodeJS.ProcessEnv): string | null {
  const home = env.CODEX_HOME;
  if (home !== undefined && home !== "") {
    return isAbsolute(home) ? join(home, "sessions") : null;
  }
  const user = env.HOME;
  return user !== undefined && isAbsolute(user) ? join(user, ".codex", "sessions") : null;
}

/** Whether Codex has the thread in its archive, a folder beside `sessions` that an unarchive moves it out of. */
export function codexArchived(env: NodeJS.ProcessEnv, threadId: string): boolean {
  const sessions = codexSessionsDir(env);
  try {
    return (
      sessions !== null &&
      readdirSync(join(dirname(sessions), "archived_sessions")).some((name) =>
        name.endsWith(`-${threadId}.jsonl`),
      )
    );
  } catch {
    return false;
  }
}

/** The dated directories, relative to the sessions directory, that can hold `threadId`. */
function candidateDays(threadId: string): string[] {
  if (!UUID_V7.test(threadId)) {
    return [];
  }
  const created = Number.parseInt(threadId.replace("-", "").slice(0, 12), 16);
  return [-1, 0, 1].map((offset) => {
    const day = new Date(created + offset * DAY_MS).toISOString();
    return join(day.slice(0, 4), day.slice(5, 7), day.slice(8, 10));
  });
}

/** The one rollout file of `threadId`; null for none or several. */
function rolloutPath(sessionsDir: string, threadId: string): string | null {
  const suffix = `-${threadId}.jsonl`;
  const found: string[] = [];
  for (const day of candidateDays(threadId)) {
    let names: string[];
    try {
      names = readdirSync(join(sessionsDir, day));
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith("rollout-") && name.endsWith(suffix)) {
        found.push(join(sessionsDir, day, name));
      }
    }
  }
  return found.length === 1 ? found[0]! : null;
}

/** The parsed first line of `path`, or null when it does not end within META_LIMIT. */
function firstRecord(path: string): unknown {
  const buffer = Buffer.alloc(META_LIMIT);
  const fd = openSync(path, "r");
  let length = 0;
  let end = -1;
  try {
    while (end < 0 && length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read === 0) {
        // A file without a newline is one record.
        end = length;
        break;
      }
      end = buffer.subarray(0, length + read).indexOf(0x0a, length);
      length += read;
    }
  } finally {
    closeSync(fd);
  }
  if (end < 0) {
    return null;
  }
  try {
    return JSON.parse(buffer.subarray(0, end).toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * The thread that spawned `threadId`, proved by its one rollout: a first `session_meta` record for
 * `threadId` whose `source.subagent.thread_spawn.parent_thread_id` is a valid, different ID, and
 * whose `parent_thread_id`, when set, names the same thread. Anything else is null.
 */
export function spawnParent(sessionsDir: string, threadId: string): string | null {
  if (!CONVERSATION_ID_PATTERN.test(threadId)) {
    return null;
  }
  const path = rolloutPath(sessionsDir, threadId);
  let record: unknown = null;
  try {
    record = path === null ? null : firstRecord(path);
  } catch {
    // An unreadable rollout proves nothing.
  }
  if (!isRecord(record) || record.type !== "session_meta" || !isRecord(record.payload)) {
    return null;
  }
  const meta = record.payload;
  const { source } = meta;
  const subagent = isRecord(source) ? source.subagent : undefined;
  const spawn = isRecord(subagent) ? subagent.thread_spawn : undefined;
  const parent = isRecord(spawn) ? spawn.parent_thread_id : undefined;
  return meta.id === threadId &&
    typeof parent === "string" &&
    CONVERSATION_ID_PATTERN.test(parent) &&
    parent !== threadId &&
    (meta.parent_thread_id == null || meta.parent_thread_id === parent)
    ? parent
    : null;
}

/**
 * The nearest spawn ancestor of `threadId` that `bound` accepts, walking at most MAX_SPAWN_DEPTH
 * generations; null when the lineage breaks first.
 */
export function spawnAncestor(
  sessionsDir: string,
  threadId: string,
  bound: (id: string) => boolean,
): string | null {
  let current = threadId;
  for (let depth = 0; depth < MAX_SPAWN_DEPTH; depth += 1) {
    const parent = spawnParent(sessionsDir, current);
    if (parent === null) {
      return null;
    }
    if (bound(parent)) {
      return parent;
    }
    current = parent;
  }
  return null;
}
