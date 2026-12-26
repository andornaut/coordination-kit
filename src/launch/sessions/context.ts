// What the commands share about the sessions of one workspace: the ports, the settings, the crew list
// and fresh observations.
import { setTimeout as delay } from "node:timers/promises";

import type { PanePorts } from "../claude/pane.ts";
import { workspaceRoot } from "../commandLine.ts";
import { readCrewList, sameSession, workspaceLayout } from "../coordinationCli.ts";
import { observeSessions } from "./observation.ts";
import type { MessageReason } from "../instructions/startupMessage.ts";
import { runTmux } from "../panes/tmux.ts";
import type { CrewList, Ports, Request, Session, WorkspaceSettings } from "../types.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";

export interface SessionContext {
  ports: Ports & PanePorts;
  settings: WorkspaceSettings;
  crewList: CrewList;
  /** Workspace Kit's own state directory. */
  stateDir: string;
  /** Why the sessions that this command launches get their startup message. */
  launchReason: MessageReason;
  /** The session NAME as tmux and the process table show it now. */
  observe: (name: string) => Session | undefined;
  /** The crew list now, or null when it records the session NAME differently from crewList. */
  current: (name: string) => CrewList | null;
}

/** The context of the sessions of CREW-LIST. */
export function sessionContext(
  ports: Ports,
  settings: WorkspaceSettings,
  crewList: CrewList,
  launchReason: MessageReason = "start",
): SessionContext {
  return {
    ports: {
      ...ports,
      tmux: ports.tmux ?? runTmux,
      now: ports.now ?? (() => Date.now()),
      sleep: ports.sleep ?? ((ms) => delay(ms)),
    },
    settings,
    crewList,
    stateDir: workspaceLayout(crewList).stateDir,
    launchReason,
    observe: (name) => observeSessions(crewList, settings, ports, [name])[0],
    current: (name) => {
      const fresh = readCrewList(ports, crewList.root);
      return sameSession(crewList, fresh, name) ? fresh : null;
    },
  };
}

/** The context of the workspace of REQUEST, as its settings and crew list are now. */
export function requestContext(ports: Ports, request: Pick<Request, "root">): SessionContext {
  const root = workspaceRoot(ports.env ?? process.env, request);
  const settings = readWorkspaceSettings(root);
  return sessionContext(ports, settings, readCrewList(ports, root));
}

/** The session NAME observed with a crew list read now, or undefined when its record changed. */
export function observeCurrent(
  { current, ports, settings }: SessionContext,
  name: string,
): Session | undefined {
  const crewList = current(name);
  return crewList ? observeSessions(crewList, settings, ports, [name])[0] : undefined;
}
