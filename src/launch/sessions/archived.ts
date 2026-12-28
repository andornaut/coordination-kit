// The sessions that the user archived in the Claude app or in Pi Roam.
import { dirname } from "node:path";

import { claudeArchived } from "../../adapters/claude/archive.ts";
import { lastAct } from "../../adapters/shared/kitAct.ts";
import { sessionLabel } from "../../core/address.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { observePiRoam } from "../pi/roam.ts";
import { type Problem, problem, startCommand } from "../problems.ts";
import { selectedSessions, sessionEntry } from "../sessionList.ts";
import type { Ports, Selection, SessionSettings } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { isStopped } from "./plan.ts";

/**
 * Whether the user archived the Claude SESSION in its app and it was not started since; see
 * claudeArchived.
 */
export const isArchived = (
  { env = process.env }: Pick<Ports, "env">,
  { root }: Pick<SessionList, "root">,
  { conversation, harness }: Pick<SessionEntry, "conversation" | "harness">,
): boolean =>
  harness === "claude" &&
  claudeArchived(env, dirname(workspaceLayout({ root }).stateDir), conversation);

/**
 * Those of the sessions NAMES that the user archived. `session stop` archives a Pi Roam session too, and
 * records it: an archived one that the kit last started is the user's.
 */
function archivedOf(
  ports: Ports,
  sessionList: SessionList,
  settings: SessionSettings,
  names: string[],
): Set<string> {
  const { stateDir } = workspaceLayout(sessionList);
  const entries = names.map((name) => sessionEntry(sessionList, name));
  const started = entries.filter(
    (entry) => entry.harness === "pi-roam" && lastAct(stateDir, entry)?.act === "started",
  );
  return new Set(
    [
      ...entries.filter((entry) => isArchived(ports, sessionList, entry)),
      ...(started.length ? observePiRoam(ports, settings, started).filter(isStopped) : []),
    ].map(({ name }) => name),
  );
}

const namesSessions = ({ addresses, names }: Selection) => addresses.length > 0 || names.length > 0;

/**
 * As selectedSessions, for a command that starts them: only one that names its address, or the
 * session, brings back an archived session.
 */
export function startableSessions(
  ports: Ports,
  sessionList: SessionList,
  settings: SessionSettings,
  selection: Selection,
): string[] {
  const names = selectedSessions(sessionList, selection);
  if (namesSessions(selection)) {
    return names;
  }
  const archived = archivedOf(ports, sessionList, settings, names);
  return names.filter((name) => !archived.has(name));
}

/** A warning for each session that startableSessions leaves out. */
export function archivedWarnings(
  ports: Ports,
  settings: SessionSettings,
  selection: Selection,
): Problem[] {
  if (namesSessions(selection)) {
    return [];
  }
  const sessionList = ports.coordination.sessionList();
  const names = selectedSessions(sessionList, selection);
  return [...archivedOf(ports, sessionList, settings, names)].map((name) => {
    const entry = sessionEntry(sessionList, name);
    return problem(
      "session-archived",
      `not started, because you archived it. To bring it back, run ${startCommand(entry)}`,
      sessionLabel(entry),
    );
  });
}
