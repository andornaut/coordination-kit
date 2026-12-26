// What the commands share about the sessions of one workspace: the ports, the settings, the session
// list and fresh observations.
import { setTimeout as delay } from "node:timers/promises";

import type { PanePorts } from "../claude/pane.ts";
import type { SessionList } from "../coordination.ts";
import type { MessageReason } from "../instructions/startupMessage.ts";
import { runTmux } from "../panes/tmux.ts";
import { sameSession } from "../sessionList.ts";
import type { Ports, Request, Session, WorkspaceSettings } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { observeSessions } from "./observation.ts";

export interface SessionContext {
  ports: Ports & PanePorts;
  settings: WorkspaceSettings;
  sessionList: SessionList;
  /** The state directory of this layer in the root. */
  stateDir: string;
  /** Why the sessions that this command launches get their startup message. */
  launchReason: MessageReason;
  /** The session NAME as tmux and the process table show it now. */
  observe: (name: string) => Session | undefined;
  /**
   * The session list now, or null when it records the session NAME differently from sessionList.
   */
  current: (name: string) => SessionList | null;
}

/** The context of the sessions of SESSION-LIST. */
export function sessionContext(
  ports: Ports,
  settings: WorkspaceSettings,
  sessionList: SessionList,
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
    sessionList,
    stateDir: workspaceLayout(sessionList).stateDir,
    launchReason,
    observe: (name) => observeSessions(sessionList, settings, ports, [name])[0],
    current: (name) => {
      const fresh = ports.coordination.sessionList();
      return sameSession(sessionList, fresh, name) ? fresh : null;
    },
  };
}

/** The context of the workspace of REQUEST, as its settings and session list are now. */
export function requestContext(ports: Ports, { root }: Pick<Request, "root">): SessionContext {
  return sessionContext(ports, readWorkspaceSettings(root), ports.coordination.sessionList());
}

/** The session NAME observed with a session list read now, or undefined when its record changed. */
export function observeCurrent(
  { current, ports, settings }: SessionContext,
  name: string,
): Session | undefined {
  const sessionList = current(name);
  return sessionList ? observeSessions(sessionList, settings, ports, [name])[0] : undefined;
}
