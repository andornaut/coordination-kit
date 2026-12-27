// Whether the user archived a Claude session in the Claude app. That only disconnects Remote
// Control: the process goes on in its pane. Claude records it in the transcript as a system record,
// which nothing that a conversation quotes can imitate.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { isRecord } from "../../core/validate.ts";
import { claudeProjectsDir, transcriptPath } from "./lineage.ts";

const CHUNK = 256 * 1024;
const ARCHIVED = /^Remote Control disconnected\b.*\bended or archived\b/;
/** What each record that counts contains, so that others are not parsed. */
const CANDIDATE = /"type":"user"|"subtype":"bridge_status"|Remote Control disconnected/;

/** The lines of the file FD, last first. */
function* linesFromEnd(fd: number): Generator<string> {
  let rest = Buffer.alloc(0);
  for (let end = fstatSync(fd).size; end > 0;) {
    const start = Math.max(0, end - CHUNK);
    const chunk = Buffer.alloc(end - start);
    const read = readSync(fd, chunk, 0, chunk.length, start);
    let text = Buffer.concat([chunk.subarray(0, read), rest]);
    for (let at = text.lastIndexOf(10); at >= 0; at = text.lastIndexOf(10)) {
      yield text.toString("utf8", at + 1);
      text = text.subarray(0, at);
    }
    rest = text;
    end = start;
  }
  yield rest.toString("utf8");
}

/** Whether the user typed the prompt RECORD. Claude before 2.1.300 records no origin. */
const isTyped = ({ isCompactSummary, isMeta, origin, toolUseResult }: Record<string, unknown>) =>
  isMeta !== true &&
  isCompactSummary !== true &&
  toolUseResult === undefined &&
  (isRecord(origin) ? origin.kind === "human" : true);

/** When LINE says the session was archived, null for a later use of the session, else undefined. */
function archivedBy(line: string): number | null | undefined {
  if (!CANDIDATE.test(line)) {
    return undefined;
  }
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(record) || record.isSidechain === true) {
    return undefined;
  }
  if (record.type === "user") {
    return isTyped(record) ? null : undefined;
  }
  if (record.type !== "system") {
    return undefined;
  }
  if (record.subtype === "bridge_status") {
    return null;
  }
  return record.subtype === "informational" && ARCHIVED.test(String(record.content))
    ? Date.parse(String(record.timestamp))
    : undefined;
}

/**
 * The settings file of a Claude conversation in LAUNCH-DIR, the private directory of the launch
 * layer. Each launch by the kit replaces it, so it dates the last one.
 */
export const claudeSettingsFile = (launchDir: string, conversation: string): string =>
  join(launchDir, "session-frontends", `${conversation}.settings.json`);

/**
 * Whether the user archived the session of `conversation` and neither the kit launched it nor the
 * user reconnected it or typed in it since. A resumed session does not reconnect by itself. A
 * transcript that cannot be read proves no archive.
 */
export function claudeArchived(
  env: NodeJS.ProcessEnv,
  varDir: string,
  conversation: string,
): boolean {
  const projects = claudeProjectsDir(env);
  const path = projects === null ? null : transcriptPath(projects, conversation);
  if (path === null) {
    return false;
  }
  try {
    const fd = openSync(path, "r");
    try {
      for (const line of linesFromEnd(fd)) {
        const at = archivedBy(line);
        if (at !== undefined) {
          const launch = statSync(claudeSettingsFile(join(varDir, "launch"), conversation), {
            throwIfNoEntry: false,
          });
          return at !== null && at > (launch?.mtimeMs ?? 0);
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // An unreadable transcript proves nothing.
  }
  return false;
}
