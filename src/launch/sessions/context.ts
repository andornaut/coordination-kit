// What the commands share about the sessions of one workspace: the ports, the settings, the crew list
// and fresh observations.
import { setTimeout as delay } from "node:timers/promises";

import type { PanePorts } from "../claude/pane.ts";
import type { CrewList } from "../coordination.ts";
import { sameSession } from "../crewList.ts";
import type { MessageReason } from "../instructions/startupMessage.ts";
import { runTmux } from "../panes/tmux.ts";
import type { Ports, Request, Session, WorkspaceSettings } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { observeSessions } from "./observation.ts";

export interface SessionContext {
  ports: Ports & PanePorts;
  settings: WorkspaceSettings;
  crewList: CrewList;
  /** The state directory of this layer in the root. */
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
      const fresh = ports.coordination.crewList();
      return sameSession(crewList, fresh, name) ? fresh : null;
    },
  };
}

/** The context of the workspace of REQUEST, as its settings and crew list are now. */
export function requestContext(ports: Ports, { root }: Pick<Request, "root">): SessionContext {
  return sessionContext(ports, readWorkspaceSettings(root), ports.coordination.crewList());
}

/** The session NAME observed with a crew list read now, or undefined when its record changed. */
export function observeCurrent(
  { current, ports, settings }: SessionContext,
  name: string,
): Session | undefined {
  const crewList = current(name);
  return crewList ? observeSessions(crewList, settings, ports, [name])[0] : undefined;
}
