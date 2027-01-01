// The group of a session in the Claude or Codex app, behind one interface per harness.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { codexSessionsDir, spawnAncestor } from "../../adapters/codex/lineage.ts";
import { CALLER_VARIABLES } from "../../adapters/shared/caller.ts";
import { sessionArgs, sessionLabel } from "../../core/address.ts";
import { shellWord } from "../../core/cli/command.ts";
import { errorMessage } from "../../core/errors.ts";
import { isRecord } from "../../core/validate.ts";
import type { Harness } from "../../registry/schema.ts";
import { applyClaude, inspectClaude } from "../claude/grouping.ts";
import { codexThreadGroup, codexThreadGrouping } from "../codex/grouping.ts";
import { missingTmuxServer } from "../panes/tmux.ts";
import { type Problem, problem } from "../problems.ts";
import { codexSocket, sessionEntry } from "../sessionList.ts";
import type { Group, LastRegroup, ProcessInfo, Regrouped, Session } from "../types.ts";
import { laterCli, workspaceLayout } from "../workspace.ts";
import type { SessionContext } from "./context.ts";
import { readProcesses } from "./observation.ts";
import { frontendFile, readPrivateJson, writePrivate } from "./privateFile.ts";

type Inspected = { group: Group } & Pick<Session, "waitsForAnswer">;

/**
 * What each harness implements. SESSION is verified in its working directory, or stranded on its
 * way there; see isStranded.
 */
interface HarnessGrouping {
  /** The session's group, without a change, and whether its app says that it waits for the user. */
  inspect: (context: SessionContext, session: Session) => Promise<Inspected>;
  /**
   * Put the session under its group and in its working directory. It never launches, stops or
   * restarts a session.
   */
  apply: (context: SessionContext, session: Session) => Promise<Regrouped>;
}

const claude: HarnessGrouping = {
  inspect: async (context, session) => ({ group: await inspectClaude(context, session) }),
  apply: applyClaude,
};

/** What came from another folder: the workspace itself, or only projects of the one there. */
type Moved = "earlier-roots" | "project-roots";

function rootsIn(stateDir: string, moved: Moved): string[] {
  const roots = readPrivateJson(resolve(stateDir, `${moved}.json`));
  return Array.isArray(roots) ? roots.filter((root) => typeof root === "string") : [];
}

/** The folders that the workspace and its projects moved away from. */
export const earlierRoots = (stateDir: string): string[] => [
  ...rootsIn(stateDir, "earlier-roots"),
  ...rootsIn(stateDir, "project-roots"),
];

/** The folders that the workspace at ROOT moved away from. */
export const earlierRootsOf = (root: string): string[] =>
  rootsIn(workspaceLayout({ root }).stateDir, "earlier-roots");

/**
 * Record that what MOVED to the workspace at ROOT was at the folders EARLIER, where Codex keeps its
 * conversations until their next start.
 */
export function recordEarlierRoots(root: string, earlier: readonly string[], moved: Moved): void {
  const { stateDir } = workspaceLayout({ root });
  const roots = new Set([...rootsIn(stateDir, moved), ...earlier]);
  writePrivate(resolve(stateDir, `${moved}.json`), `${JSON.stringify([...roots])}\n`);
}

/** The control socket and target of a Codex session. */
export function codexTarget(
  { sessionList, stateDir }: SessionContext,
  { conversation, cwd }: Session,
) {
  const { root } = sessionList;
  return {
    socket: codexSocket(sessionList),
    target: { threadId: conversation, cwd, root, earlierRoots: earlierRoots(stateDir) },
  };
}

/** Why a thread in any state but `idle` and `systemError` keeps its directory. */
export const CODEX_NOT_IDLE =
  "Codex does not report the conversation as idle: it runs a turn or is not loaded";

/**
 * The group of a Codex thread that ROOT groups, after codexThreadGrouping returned STATUS.
 */
export const codexGroup = (
  status: Awaited<ReturnType<typeof codexThreadGrouping>>,
  root: string,
): Group =>
  status === "deferred"
    ? { state: "unverified", directory: null, reason: CODEX_NOT_IDLE }
    : { state: "verified", directory: root };

async function applyCodex(context: SessionContext, session: Session): Promise<Regrouped> {
  const verifyBinding = async () => {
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
    const { socket, target } = codexTarget(context, session);
    const group = context.ports.codexThreadGrouping ?? codexThreadGrouping;
    const status = await group(socket, target, verifyBinding);
    return {
      ...(status === "deferred"
        ? { action: "skipped", reason: CODEX_NOT_IDLE }
        : { action: status === "set" ? "regrouped" : "unchanged" }),
      group: codexGroup(status, target.root),
    };
  } catch (error) {
    const reason = errorMessage(error);
    return { action: "failed", reason, group: { state: "unverified", directory: null, reason } };
  }
}

const codex: HarnessGrouping = {
  async inspect(context, session) {
    try {
      const { socket, target } = codexTarget(context, session);
      const read = context.ports.codexThreadGroup ?? codexThreadGroup;
      const { directory, waitsForAnswer } = await read(socket, target);
      const group: Group =
        directory === target.root
          ? { state: "verified", directory }
          : {
              state: "unverified",
              directory,
              reason: `The conversation is in ${directory}, not ${target.root}`,
            };
      return { group, ...(waitsForAnswer ? { waitsForAnswer } : {}) };
    } catch (error) {
      return { group: { state: "unverified", directory: null, reason: errorMessage(error) } };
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
    inspect: async () => ({ group }),
    apply: async () => ({ action: "unchanged", group }),
  };
}

const GROUPINGS: Record<Harness, HarnessGrouping> = {
  claude,
  codex,
  grok: ungrouped("Grok has no session groups"),
  vibe: ungrouped("Vibe has no session groups"),
  pi: ungrouped("Pi has no session groups"),
  "pi-roam": ungrouped("Pi Roam keeps the session in the project that has it"),
};

export const groupingFor = (harness: Harness): HarnessGrouping => GROUPINGS[harness];

/** What `status` reports for SESSION. A session that is not live has no group. */
export const inspectGroup = async (
  context: SessionContext,
  session: Session,
): Promise<Inspected> =>
  session.state === "live"
    ? groupingFor(session.harness).inspect(context, session)
    : { group: { state: "none", directory: null, reason: "The session is not live" } };

/** A problem for each of SESSIONS whose group is not verified. */
export function unverifiedGroupProblems(
  sessions: Pick<Session, "address" | "group" | "harness" | "regroup">[],
): Problem[] {
  return sessions
    .filter(({ group }) => group?.state === "unverified")
    .map(({ address, group, harness, regroup }) =>
      problem(
        "group-unverified",
        `the session's group in its app is not verified: ${String(group?.reason)}. ${
          regroup?.action === "scheduled"
            ? "A regroup is scheduled for when the session is idle"
            : `Run session regroup ${sessionArgs({ address, harness })}`
        }`,
        sessionLabel({ address, harness }),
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

/** The names of those of SESSIONS that run the present command, themselves or in a subagent. */
export function callersOf({ ports, sessionList }: SessionContext, sessions: Session[]): string[] {
  const all = readProcesses(ports, sessionList);
  const { env = process.env } = ports;
  // The app server, not the frontend, runs the commands of a Codex session, and its subagents have
  // threads of their own.
  const thread = env.CODEX_THREAD_ID;
  const rollouts = codexSessionsDir(env);
  const calls = ({ conversation, harness }: Session): boolean =>
    harness === "codex" &&
    thread !== undefined &&
    (thread === conversation ||
      (rollouts !== null && spawnAncestor(rollouts, thread, (id) => id === conversation) !== null));
  const calling = sessions.filter(
    (session) =>
      runsUnder(all, ports.pid ?? process.pid, session) ||
      calls(session) ||
      // The server's worker runs those of a Pi Roam session.
      (session.harness === "pi-roam" && env.PI_ROAM_SESSION_ID === session.conversation),
  );
  return calling.map(({ name }) => name);
}

/** Set for a command of runDetached, whose output goes to detachedOutput. */
export const DETACHED = "COORDINATION_KIT_DETACHED";
/** The value of DETACHED for a stop that ends the session only while it is archived. */
export const WHILE_ARCHIVED = "while-archived";
/** The value of DETACHED for a stop that ends a one-off session only while its work is finished. */
export const WHILE_FINISHED = "while-finished";

/** The private file that holds the output of the last command of runDetached at ROOT. */
export const detachedOutput = (root: string): string =>
  resolve(workspaceLayout({ root }).stateDir, "detached-output.log");

/** The CLI that runDetached runs at ROOT. Throws when it is missing. */
export function detachedCli(ports: SessionContext["ports"], root: string): string {
  try {
    return laterCli(root, ports);
  } catch (error) {
    throw new Error(`Not scheduled: ${errorMessage(error)}`, { cause: error });
  }
}

/**
 * Have the tmux server run the command ARGS, so that it outlives the caller's turn, and return the
 * file that gets its output. Without a tmux server or tmux, as when every session is in Pi Roam, a
 * detached shell runs it.
 */
function runDetached(
  ports: SessionContext["ports"],
  root: string,
  args: string[],
  mark: string,
): string {
  const cli = detachedCli(ports, root);
  const output = detachedOutput(root);
  // The shell truncates this file, which is private from here on.
  writePrivate(output, "");
  const { XDG_CONFIG_HOME: config } = process.env;
  const run = [
    // The server can have the environment of the session that started it.
    "env",
    ...CALLER_VARIABLES.flatMap((name) => ["-u", name]),
    // It reads the same user configuration as this command.
    ...(config ? [`XDG_CONFIG_HOME=${config}`] : ["-u", "XDG_CONFIG_HOME"]),
    `${DETACHED}=${mark}`,
    process.execPath,
    cli,
    "--workspace",
    root,
    ...args,
  ]
    .map(shellWord)
    .join(" ");
  const command = `${run} >${shellWord(output)} 2>&1`;
  try {
    // tmux expands formats in the command.
    ports.tmux(["run-shell", "-b", command.replaceAll("#", "##")]);
  } catch (error) {
    if (!missingTmuxServer(error) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    const options = { detached: true, stdio: "ignore" } as const;
    spawn("sh", ["-c", command], options).unref();
  }
  return output;
}

/** Run `session VERB` with ARGS for the session NAME in a detached process, with DETACHED as MARK. */
export function runDetachedFor(
  { ports, sessionList }: SessionContext,
  verb: "regroup" | "restart" | "stop",
  name: string,
  args: string[] = [],
  mark = "1",
): string {
  const { address, harness } = sessionEntry(sessionList, name);
  const command = ["session", verb, address, "--harness", harness, ...args];
  return runDetached(ports, sessionList.root, command, mark);
}

/**
 * Whether SESSION is verified outside its working directory, where an interrupted command left it.
 */
export const isStranded = (session: Session): boolean =>
  session.state === "blocked" && session.problemCode === "working-directory-not-reached";

export function readLastRegroup(stateDir: string, id: string): LastRegroup | null {
  const found = readPrivateJson(frontendFile(stateDir, id, "regroup.json"));
  return isRecord(found) &&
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
