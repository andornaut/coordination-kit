// The group of a session in its native app, behind one interface per harness.
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { applyClaude, inspectClaude, obstacleClaude } from "./claude-grouping.ts";
import type { PanePorts } from "./claude-pane.ts";
import { codexThreadGroup, codexThreadGrouping } from "./codex-grouping.ts";
import {
  errorMessage,
  IDENTITY_VARIABLES,
  isObject,
  readCrewList,
  sameSession,
  workspaceLayout,
} from "./coordination-cli.ts";
import { workspaceCliPath } from "./installed-kits.ts";
import { frontendFile, readPrivateJson, writePrivate } from "./private-file.ts";
import {
  missingTmuxServer,
  observeSessions,
  readProcesses,
  runTmux,
} from "./session-observation.ts";
import { quote } from "./shell-quote.ts";
import type {
  CrewList,
  Group,
  Harness,
  LastRegroup,
  Ports,
  ProcessInfo,
  Regrouped,
  Session,
  Tmux,
  WorkspaceSettings,
} from "./types.ts";

export interface GroupingContext {
  ports: Ports & PanePorts;
  settings: WorkspaceSettings;
  crewList: CrewList;
  /** Workspace Kit's own state directory. */
  stateDir: string;
  /** The session NAME as tmux and the process table show it now. */
  observe: (name: string) => Session | undefined;
  /** The crew list now, or null when it records the session NAME differently from crewList. */
  current: (name: string) => CrewList | null;
}

/** The context of the sessions of CREW-LIST. */
export function groupingContext(
  ports: Ports,
  settings: WorkspaceSettings,
  crewList: CrewList,
): GroupingContext {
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
    observe: (name) => observeSessions(crewList, settings, ports, [name])[0],
    current: (name) => {
      const fresh = readCrewList(ports, crewList.root);
      return sameSession(crewList, fresh, name) ? fresh : null;
    },
  };
}

/**
 * What each harness implements. SESSION is verified in its checkout, or stranded on its way there;
 * see isStranded.
 */
export interface HarnessGrouping {
  /** The session's group, without a change. */
  inspect: (context: GroupingContext, session: Session) => Promise<Group>;
  /** Why the session cannot be regrouped now, or null. */
  obstacle: (context: GroupingContext, session: Session) => Promise<string | null>;
  /**
   * Put the session under its group and in its checkout. It never launches, stops or restarts a
   * session.
   */
  apply: (context: GroupingContext, session: Session) => Promise<Regrouped>;
}

const claude: HarnessGrouping = {
  inspect: async (context, session) => inspectClaude(context, session),
  obstacle: async (context, session) => obstacleClaude(context, session),
  apply: applyClaude,
};

/** The control socket and target of a Codex session, or null without a control socket. */
function codexTarget({ crewList }: GroupingContext, { conversation, cwd, name }: Session) {
  const nativeCwd = crewList.sessions[name]?.codexNativeCwd;
  const socket = crewList.codexControlSocket;
  return nativeCwd && socket
    ? { socket, target: { threadId: conversation, cwd, nativeCwd } }
    : null;
}

const CODEX_NONE: Group = {
  state: "none",
  directory: null,
  reason: "Coordination Kit reports no Codex control socket",
};
/** Why a thread in any state but `idle` and `systemError` keeps its directory. */
export const CODEX_NOT_IDLE =
  "Codex does not report the conversation as idle: it runs a turn or is not loaded";

async function applyCodex(context: GroupingContext, session: Session): Promise<Regrouped> {
  const found = codexTarget(context, session);
  if (!found) {
    return { action: "unchanged", group: CODEX_NONE };
  }
  const { socket, target } = found;
  const verifyBinding = () => {
    const current = context.observe(session.name);
    if (
      current?.state !== "live" ||
      current.conversation !== session.conversation ||
      current.pane !== session.pane ||
      current.cwd !== session.cwd ||
      context.current(session.name) === null
    ) {
      throw new Error("Exact live Codex binding changed during grouping");
    }
  };
  const failure = (action: "skipped" | "failed", reason: string): Regrouped => ({
    action,
    reason,
    group: { state: "unverified", directory: null, reason },
  });
  try {
    const group = context.ports.codexThreadGrouping ?? codexThreadGrouping;
    const status = await group(socket, target, verifyBinding);
    return status === "deferred"
      ? failure("skipped", CODEX_NOT_IDLE)
      : {
          action: status === "set" ? "regrouped" : "unchanged",
          group: { state: "verified", directory: target.nativeCwd },
        };
  } catch (error) {
    return failure("failed", errorMessage(error));
  }
}

const codex: HarnessGrouping = {
  async inspect(context, session) {
    const found = codexTarget(context, session);
    if (!found) {
      return CODEX_NONE;
    }
    try {
      const read = context.ports.codexThreadGroup ?? codexThreadGroup;
      const { directory } = await read(found.socket, found.target);
      return directory === found.target.nativeCwd
        ? { state: "verified", directory }
        : {
            state: "unverified",
            directory,
            reason: `The conversation is in ${directory}, not ${found.target.nativeCwd}`,
          };
    } catch (error) {
      return { state: "unverified", directory: null, reason: errorMessage(error) };
    }
  },
  async obstacle(context, session) {
    const found = codexTarget(context, session);
    if (!found) {
      return null;
    }
    try {
      const read = context.ports.codexThreadGroup ?? codexThreadGroup;
      return (await read(found.socket, found.target)).idle ? null : CODEX_NOT_IDLE;
    } catch (error) {
      return errorMessage(error);
    }
  },
  apply: applyCodex,
};

/** The grouping of a harness whose sessions are not moved, for REASON. */
function ungrouped(reason: string): HarnessGrouping {
  const group: Group = {
    state: "unsupported",
    directory: null,
    reason,
  };
  return {
    inspect: async () => group,
    obstacle: async () => null,
    apply: async () => ({ action: "unchanged", group }),
  };
}

const GROUPINGS: Record<Harness, HarnessGrouping> = {
  claude,
  codex,
  mistral: ungrouped("Vibe has no session groups"),
  pi: ungrouped("Pi has no session groups"),
  "pi-roam": ungrouped("Pi Roam keeps the session in the project that has it"),
};

export const groupingFor = (harness: Harness): HarnessGrouping => GROUPINGS[harness];

/** The group that `status` reports for SESSION. A session that is not live has none. */
export async function inspectGroup(context: GroupingContext, session: Session): Promise<Group> {
  return session.state === "live"
    ? groupingFor(session.harness).inspect(context, session)
    : { state: "none", directory: null, reason: "The session is not live" };
}

/** Record the last regroup of conversation ID for status. */
export function recordRegroup(stateDir: string, id: string, last: LastRegroup): void {
  writePrivate(frontendFile(stateDir, id, "regroup.json"), `${JSON.stringify(last, null, 2)}\n`);
}

/** Whether PID runs under the frontend of SESSION. */
function runsUnder(all: ProcessInfo[], pid: number, session: Session): boolean {
  const parents = new Map(all.map((entry) => [entry.pid, entry.ppid]));
  const seen = new Set<number>();
  for (
    let current: number | undefined = pid;
    current !== undefined && !seen.has(current);
    current = parents.get(current)
  ) {
    if (current === session.frontendPid) {
      return true;
    }
    seen.add(current);
  }
  return false;
}

/** Whether one of SESSIONS runs the present command. */
export function ownsCaller({ crewList, ports }: GroupingContext, sessions: Session[]): boolean {
  const all = readProcesses(ports, crewList);
  return sessions.some(
    (session) =>
      runsUnder(all, ports.pid ?? process.pid, session) ||
      // The app server, not the frontend, runs the commands of a Codex session.
      (session.harness === "codex" &&
        (ports.env ?? process.env).CODEX_THREAD_ID === session.conversation) ||
      // The server's worker runs those of a Pi Roam session.
      (session.harness === "pi-roam" &&
        (ports.env ?? process.env).PI_ROAM_SESSION_ID === session.conversation),
  );
}

/** Set for a command of runDetached, whose failure nobody sees. */
export const DETACHED = "WORKSPACE_KIT_DETACHED";

/**
 * Have the tmux server run the Workspace Kit command ARGS, so that it outlives the caller's turn. A
 * workspace whose sessions are all in Pi Roam can have no tmux server.
 */
export function runDetached(tmux: Tmux, root: string, args: string[]): void {
  const command = [
    // The server can have the environment of the session that started it.
    "env",
    ...IDENTITY_VARIABLES.flatMap((name) => ["-u", name]),
    `${DETACHED}=1`,
    process.execPath,
    workspaceCliPath(root),
    "--root",
    root,
    ...args,
  ]
    .map(quote)
    .join(" ")
    // tmux expands formats in the command.
    .replaceAll("#", "##");
  try {
    tmux(["run-shell", "-b", `${command} >/dev/null 2>&1`]);
  } catch (error) {
    if (!missingTmuxServer(error)) {
      throw error;
    }
    const options = { detached: true, stdio: "ignore" } as const;
    spawn("sh", ["-c", command.replaceAll("##", "#")], options).unref();
  }
}

/** Regroup the session NAME once it is idle. */
export const scheduleRegroup = (tmux: Tmux, root: string, name: string): void =>
  runDetached(tmux, root, ["regroup", "--when-idle", name]);

/** Whether SESSION is verified outside its checkout, where an interrupted command left it. */
export const isStranded = (session: Session): boolean =>
  session.state === "blocked" && session.problemCode === "checkout-not-reached";

export function readLastRegroup(stateDir: string, id: string): LastRegroup | null {
  const found = readPrivateJson(frontendFile(stateDir, id, "regroup.json"));
  return isObject(found) &&
    typeof found.at === "string" &&
    typeof found.action === "string" &&
    (found.reason === undefined || typeof found.reason === "string")
    ? {
        at: found.at,
        action: found.action,
        ...(found.reason === undefined ? {} : { reason: found.reason }),
      }
    : null;
}
