// The group of a session in the Claude or Codex app, behind one interface per harness.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { applyClaude, inspectClaude, obstacleClaude } from "../claude/grouping.ts";
import { codexThreadGroup, codexThreadGrouping } from "../codex/grouping.ts";
import { workspaceLayout } from "../coordinationCli.ts";
import { workspaceCliPath } from "../delivery/installedKits.ts";
import { IDENTITY_VARIABLES } from "../delivery/kitProcess.ts";
import { frontendFile, readPrivateJson, writePrivate } from "./privateFile.ts";
import { type Problem, problem } from "../problems.ts";
import type { SessionContext } from "./context.ts";
import { readProcesses } from "./observation.ts";
import { quote } from "../panes/shellQuote.ts";
import { missingTmuxServer } from "../panes/tmux.ts";
import type {
  Group,
  Harness,
  LastRegroup,
  ProcessInfo,
  Regrouped,
  Session,
  Tmux,
} from "../types.ts";
import { errorMessage, isObject } from "../values.ts";

/**
 * What each harness implements. SESSION is verified in its working directory, or stranded on its
 * way there; see isStranded.
 */
interface HarnessGrouping {
  /** The session's group, without a change. */
  inspect: (context: SessionContext, session: Session) => Promise<Group>;
  /** Why the session cannot be regrouped now, or null. */
  obstacle: (context: SessionContext, session: Session) => Promise<string | null>;
  /**
   * Put the session under its group and in its working directory. It never launches, stops or
   * restarts a session.
   */
  apply: (context: SessionContext, session: Session) => Promise<Regrouped>;
}

const claude: HarnessGrouping = {
  inspect: async (context, session) => inspectClaude(context, session),
  obstacle: async (context, session) => obstacleClaude(context, session),
  apply: applyClaude,
};

/** The control socket and target of a Codex session, or null without a control socket. */
function codexTarget({ crewList }: SessionContext, { conversation, cwd, name }: Session) {
  const nativeCwd = crewList.sessions[name]?.codexNativeCwd;
  const socket = crewList.codexControlSocket;
  return nativeCwd && socket
    ? { socket, target: { threadId: conversation, cwd, nativeCwd, root: crewList.root } }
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

/** The group of a Codex thread that NATIVE-CWD groups, after codexThreadGrouping returned STATUS. */
export const codexGroup = (
  status: Awaited<ReturnType<typeof codexThreadGrouping>>,
  nativeCwd: string,
): Group =>
  status === "deferred"
    ? { state: "unverified", directory: null, reason: CODEX_NOT_IDLE }
    : { state: "verified", directory: nativeCwd };

async function applyCodex(context: SessionContext, session: Session): Promise<Regrouped> {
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
  try {
    const group = context.ports.codexThreadGrouping ?? codexThreadGrouping;
    const status = await group(socket, target, verifyBinding);
    return {
      ...(status === "deferred"
        ? { action: "skipped", reason: CODEX_NOT_IDLE }
        : { action: status === "set" ? "regrouped" : "unchanged" }),
      group: codexGroup(status, target.nativeCwd),
    };
  } catch (error) {
    const reason = errorMessage(error);
    return { action: "failed", reason, group: { state: "unverified", directory: null, reason } };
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
  vibe: ungrouped("Vibe has no session groups"),
  pi: ungrouped("Pi has no session groups"),
  "pi-roam": ungrouped("Pi Roam keeps the session in the project that has it"),
};

export const groupingFor = (harness: Harness): HarnessGrouping => GROUPINGS[harness];

/** The group that `status` reports for SESSION. A session that is not live has none. */
export async function inspectGroup(context: SessionContext, session: Session): Promise<Group> {
  return session.state === "live"
    ? groupingFor(session.harness).inspect(context, session)
    : { state: "none", directory: null, reason: "The session is not live" };
}

/** A problem for each of SESSIONS whose group is not verified. */
export function unverifiedGroupProblems(
  sessions: Pick<Session, "group" | "name" | "regroup">[],
): Problem[] {
  return sessions
    .filter(({ group }) => group?.state === "unverified")
    .map(({ group, name, regroup }) =>
      problem(
        "group-unverified",
        `the session's group in its app is not verified: ${String(group?.reason)}. ${
          regroup?.action === "scheduled"
            ? "A regroup is scheduled for when the session is idle"
            : `Run workspace-kit regroup --session ${name}`
        }`,
        name,
      ),
    );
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
export function ownsCaller({ crewList, ports }: SessionContext, sessions: Session[]): boolean {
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

/** Set for a command of runDetached, whose output goes to detachedOutput. */
export const DETACHED = "WORKSPACE_KIT_DETACHED";

/** The private file that holds the output of the last command of runDetached at ROOT. */
export const detachedOutput = (root: string): string =>
  resolve(workspaceLayout({ root }).stateDir, "detached-output.log");

/**
 * Have the tmux server run the Workspace Kit command ARGS, so that it outlives the caller's turn, and
 * return the file that gets its output. Without a tmux server, as when every session is in Pi Roam, a
 * detached shell runs it. Throws when the installed CLI, which the command runs, is missing.
 */
export function runDetached(tmux: Tmux, root: string, args: string[]): string {
  const cli = workspaceCliPath(root);
  if (!existsSync(cli)) {
    throw new Error(`Not scheduled: the Workspace Kit CLI that would run is missing: ${cli}`);
  }
  const output = detachedOutput(root);
  // The shell truncates this file, which is private from here on.
  writePrivate(output, "");
  const run = [
    // The server can have the environment of the session that started it.
    "env",
    ...IDENTITY_VARIABLES.flatMap((name) => ["-u", name]),
    `${DETACHED}=1`,
    process.execPath,
    cli,
    "--root",
    root,
    ...args,
  ]
    .map(quote)
    .join(" ");
  const command = `${run} >${quote(output)} 2>&1`;
  try {
    // tmux expands formats in the command.
    tmux(["run-shell", "-b", command.replaceAll("#", "##")]);
  } catch (error) {
    if (!missingTmuxServer(error)) {
      throw error;
    }
    const options = { detached: true, stdio: "ignore" } as const;
    spawn("sh", ["-c", command], options).unref();
  }
  return output;
}

/** Regroup the session NAME once it is idle. */
export const scheduleRegroup = (tmux: Tmux, root: string, name: string): string =>
  runDetached(tmux, root, ["regroup", "--when-idle", "--session", name]);

/** Whether SESSION is verified outside its working directory, where an interrupted command left it. */
export const isStranded = (session: Session): boolean =>
  session.state === "blocked" && session.problemCode === "working-directory-not-reached";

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
