// The sessions that the user archived in the Claude app, Codex or Pi Roam.
import { dirname } from "node:path";

import { userArchived } from "../../adapters/archive.ts";
import { lastAct } from "../../adapters/shared/kitAct.ts";
import { sessionLabel } from "../../core/address.ts";
import type { SessionList } from "../coordination.ts";
import { observePiRoam } from "../pi/roam.ts";
import { type Problem, problem, startCommand } from "../problems.ts";
import { selectedSessions, sessionEntry } from "../sessionList.ts";
import type { Ports, Selection, SessionSettings } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { isStopped } from "./plan.ts";

interface Archive {
  ports: Pick<Ports, "env" | "piRoam">;
  sessionList: SessionList;
  settings: SessionSettings;
}

/**
 * Those of the sessions NAMES that the user archived and that were not started since; see userArchived. The
 * server is asked only about the Pi Roam sessions that the kit last started.
 */
export function archivedOf(
  { ports, sessionList, settings }: Archive,
  names: string[],
): Set<string> {
  const { env = process.env } = ports;
  const { stateDir } = workspaceLayout(sessionList);
  const entries = names.map((name) => sessionEntry(sessionList, name));
  const started = entries.filter(
    (entry) => entry.harness === "pi-roam" && lastAct(stateDir, entry)?.act === "started",
  );
  const observed = started.length ? observePiRoam(ports, settings, sessionList.root, started) : [];
  const stopped = new Set(observed.filter(isStopped).map(({ name }) => name));
  return new Set(
    entries
      .filter((entry) => userArchived(env, dirname(stateDir), entry, stopped.has(entry.name)))
      .map(({ name }) => name),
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
  const archived = archivedOf({ ports, sessionList, settings }, names);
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
  return [...archivedOf({ ports, sessionList, settings }, names)].map((name) => {
    const entry = sessionEntry(sessionList, name);
    return problem(
      "session-archived",
      `not started, because you archived it. To bring it back, run ${startCommand(entry)}`,
      sessionLabel(entry),
    );
  });
}
