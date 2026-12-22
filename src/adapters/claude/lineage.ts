// The /clear lineage proof a Claude transcript carries. A cleared session's transcript
// `<projects>/<project>/<id>.jsonl` opens with one `derived-from` record naming its predecessors,
// nearest first. The transcript is searched across every project directory.
// Only the header is read: records before the first `user` or `assistant` record, within
// HEADER_LIMIT bytes.
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";

/** The most transcript bytes read for the header. */
const HEADER_LIMIT = 64 * 1024;

/**
 * `$CLAUDE_CONFIG_DIR/projects`, else `$HOME/.claude/projects`; null when the chosen variable is
 * unset or not an absolute path.
 */
export function claudeProjectsDir(env: NodeJS.ProcessEnv): string | null {
  const config = env.CLAUDE_CONFIG_DIR;
  if (config !== undefined && config !== "") {
    return isAbsolute(config) ? join(config, "projects") : null;
  }
  const home = env.HOME;
  return home !== undefined && isAbsolute(home) ? join(home, ".claude", "projects") : null;
}

/** The one regular file `<id>.jsonl` across the project directories; null for none or several. */
export function transcriptPath(projectsDir: string, sessionId: string): string | null {
  let projects;
  try {
    projects = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const found = projects
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(projectsDir, entry.name, `${sessionId}.jsonl`))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true);
  return found.length === 1 ? found[0]! : null;
}

/** The parsed header records, or null when the header does not end within HEADER_LIMIT. */
function headerRecords(path: string): Record<string, unknown>[] | null {
  const buffer = Buffer.alloc(HEADER_LIMIT + 1);
  const fd = openSync(path, "r");
  let length = 0;
  try {
    let read;
    do {
      read = readSync(fd, buffer, length, buffer.length - length, length);
      length += read;
    } while (read > 0 && length < buffer.length);
  } finally {
    closeSync(fd);
  }
  const complete = length <= HEADER_LIMIT;
  const lines = buffer.subarray(0, Math.min(length, HEADER_LIMIT)).toString("utf8").split("\n");
  if (!complete) {
    // The last line may be cut at the limit.
    lines.pop();
  }
  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null || Array.isArray(record)) {
      continue;
    }
    const { type } = record as { type?: unknown };
    if (type === "user" || type === "assistant") {
      return records;
    }
    records.push(record as Record<string, unknown>);
  }
  return complete ? records : null;
}

/**
 * The `sessions` entries of the one `derived-from` record for `sessionId` in the transcript at
 * `path`, nearest first; null when the header has none, several or one for another session.
 */
function derivedEntries(path: string | null, sessionId: string): unknown[] | null {
  let records: Record<string, unknown>[] | null = null;
  try {
    records = path === null ? null : headerRecords(path);
  } catch {
    // An unreadable transcript proves nothing.
  }
  const derived = records?.filter((record) => record.type === "derived-from") ?? [];
  if (derived.length !== 1) {
    return null;
  }
  const [{ sessionId: owner, sessions }] = derived as [Record<string, unknown>];
  return owner === sessionId && Array.isArray(sessions) ? sessions : null;
}

/** The leading `clear` predecessors in `entries`: valid IDs other than `sessionId`, distinct. */
function clears(entries: readonly unknown[], sessionId: string): string[] {
  const ids: string[] = [];
  for (const entry of entries) {
    const { id, type, via } = (entry ?? {}) as { id?: unknown; type?: unknown; via?: unknown };
    if (
      type !== "claude_code_session" ||
      via !== "clear" ||
      typeof id !== "string" ||
      !CONVERSATION_ID_PATTERN.test(id) ||
      id === sessionId ||
      ids.includes(id)
    ) {
      break;
    }
    ids.push(id);
  }
  return ids;
}

/**
 * The conversations `sessionId` was cleared from, oldest first, back to the first that `known`
 * accepts. A transcript after several /clears opens with one `derived-from` record listing the
 * whole chain, nearest first; its leading `clear` entries form the chain, and later `compact` or
 * `resume` entries end it. At most `depth` entries; no known conversation among them is null.
 */
export function clearChain(
  projectsDir: string,
  sessionId: string,
  known: (conversation: string) => boolean,
  depth: number,
): string[] | null {
  if (!CONVERSATION_ID_PATTERN.test(sessionId)) {
    return null;
  }
  const entries = derivedEntries(transcriptPath(projectsDir, sessionId), sessionId);
  const chain = clears(entries ?? [], sessionId).slice(0, depth);
  const end = chain.findIndex(known);
  return end === -1 ? null : chain.slice(0, end + 1).reverse();
}
