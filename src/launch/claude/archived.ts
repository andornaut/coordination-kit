// The Claude sessions that the user archived in the Claude app.
import { dirname } from "node:path";

import { claudeArchived } from "../../adapters/claude/archive.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { selectedSessions, sessionEntry } from "../sessionList.ts";
import type { Ports, Selection } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";

/** Whether the user archived SESSION in its app and it was not started since; see claudeArchived. */
export const isArchived = (
  { env = process.env }: Pick<Ports, "env">,
  { root }: Pick<SessionList, "root">,
  { conversation, harness }: Pick<SessionEntry, "conversation" | "harness">,
): boolean =>
  harness === "claude" &&
  claudeArchived(env, dirname(workspaceLayout({ root }).stateDir), conversation);

/**
 * As selectedSessions, for a command that starts them: only one that names its address, or the
 * session, brings back an archived session.
 */
export function startableSessions(
  ports: Pick<Ports, "env">,
  sessionList: SessionList,
  selection: Selection,
): string[] {
  const names = selectedSessions(sessionList, selection);
  return selection.addresses.length || selection.names.length
    ? names
    : names.filter((name) => !isArchived(ports, sessionList, sessionEntry(sessionList, name)));
}
