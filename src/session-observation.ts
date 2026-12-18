import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";

import { isHarness, roleEntry } from "./coordination-cli.ts";
import { identity, plan } from "./session-plan.ts";
import type {
  Pane,
  Ports,
  ProcessInfo,
  RoleList,
  Session,
  SessionSettings,
  Tmux,
} from "./types.ts";

export const runTmux: Tmux = (args) =>
  execFileSync("tmux", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

function processField<T>(path: string, read: () => T): T | null | undefined {
  try {
    return read();
  } catch (error) {
    if (errorCode(error) === "ESRCH") {
      return null;
    }
    if (errorCode(error) === "ENOENT") {
      try {
        lstatSync(path);
      } catch (parentError) {
        if (["ENOENT", "ESRCH"].includes(errorCode(parentError) ?? "")) {
          return null;
        }
      }
    }
    return undefined;
  }
}

/** The kernel's clock ticks per second, in which /proc reports process start times. */
export function systemClockTicks(): number {
  return Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
}

// The fields of /proc/PID/stat after the command name, from the state (field 3).
const statFields = (stat: string) => stat.slice(stat.lastIndexOf(")") + 2).split(" ");

/** Whether a command line runs `coordination-kit wake channel`, as a Claude frontend launches it. */
function isWakeChannel(args: string[]): boolean {
  return args.length > 2 && args.at(-2) === "wake" && args.at(-1) === "channel";
}

/**
 * The wake channels below Claude frontends, with each start time from its `starttime` (field 22 of
 * /proc/PID/stat, in clock ticks since boot) and the boot time `btime` of /proc/stat.
 */
function wakeChannels(
  proc: string,
  all: ProcessInfo[],
  stats: Map<number, string>,
  clockTicks: () => number,
): void {
  const below = new Set(all.filter((p) => p.harness === "claude").map((p) => p.pid));
  for (let size = -1; size !== below.size;) {
    size = below.size;
    all.filter((p) => below.has(p.ppid) && !p.harness).forEach((p) => below.add(p.pid));
  }
  let boot: { btime: number; hz: number } | null | undefined;
  for (const entry of all) {
    if (entry.harness || entry.pid === undefined || !below.has(entry.pid)) {
      continue;
    }
    const path = `${proc}/${entry.pid}`;
    const cmdline = processField(path, () => readFileSync(`${path}/cmdline`, "utf8"));
    if (typeof cmdline !== "string" || !isWakeChannel(cmdline.split("\0").filter(Boolean))) {
      continue;
    }
    entry.channel = true;
    if (boot === undefined) {
      try {
        const btime = /^btime (\d+)$/m.exec(readFileSync(`${proc}/stat`, "utf8"))?.[1];
        const hz = clockTicks();
        boot = btime && hz > 0 ? { btime: Number(btime), hz } : null;
      } catch {
        boot = null;
      }
    }
    const ticks = Number(statFields(stats.get(entry.pid) ?? "")[19]);
    if (boot && Number.isSafeInteger(ticks)) {
      entry.startedAt = boot.btime * 1000 + Math.round((ticks * 1000) / boot.hz);
    }
  }
}

// A null socket marks every Codex frontend as lacking the managed remote endpoint.
export function processes(
  proc: string,
  socket: string | null,
  clockTicks: () => number = systemClockTicks,
): ProcessInfo[] {
  const all: ProcessInfo[] = [];
  const stats = new Map<number, string>();
  for (const pid of readdirSync(proc).filter((p) => /^\d+$/.test(p))) {
    const path = `${proc}/${pid}`;
    const stat = processField(path, () => readFileSync(`${path}/stat`, "utf8"));
    if (stat == null) {
      continue;
    }
    const ppid = Number(statFields(stat)[1]);
    const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    const entry = { pid: Number(pid), ppid };
    if (!isHarness(comm)) {
      stats.set(entry.pid, stat);
      all.push(entry);
      continue;
    }
    const cmdline = processField(path, () => readFileSync(`${path}/cmdline`, "utf8"));
    if (cmdline === null) {
      continue;
    }
    const cwd = processField(path, () => readlinkSync(`${path}/cwd`));
    if (cwd === null) {
      continue;
    }
    const frontend =
      cmdline === undefined
        ? { harness: comm, unreadable: "command line" }
        : identity(socket, cmdline.split("\0").filter(Boolean));
    all.push({
      ...entry,
      ...frontend,
      ...(cwd === undefined ? { unreadable: "working directory" } : { cwd }),
    });
  }
  wakeChannels(proc, all, stats, clockTicks);
  return all;
}

// The boot time /proc reports has whole-second precision and follows clock adjustments, so a
// channel counts as older than an install only by more than this margin.
const START_TOLERANCE_MS = 5000;

/**
 * Each selected role whose running Claude frontend, its registered Claude conversation, has a
 * wake channel that started before `installedAt`, the change time of the installed Coordination
 * Kit CLI. Such a channel still runs the code it started with, so it can accept wakes that never
 * surface. Reconnecting the MCP server or restarting the session replaces it.
 */
export function staleChannelProblems(
  roleList: RoleList,
  roles: string[],
  all: ProcessInfo[],
  installedAt: number,
): string[] {
  const problems: string[] = [];
  for (const role of roles) {
    const id = roleEntry(roleList, role).conversations.claude;
    const frontends = new Set(
      all.filter((p) => id && p.harness === "claude" && p.id === id).map((p) => p.pid),
    );
    for (let size = -1; size !== frontends.size;) {
      size = frontends.size;
      all.filter((p) => frontends.has(p.ppid) && !p.harness).forEach((p) => frontends.add(p.pid));
    }
    const stale = all.some(
      (p) =>
        p.channel &&
        frontends.has(p.pid) &&
        p.startedAt !== undefined &&
        p.startedAt + START_TOLERANCE_MS < installedAt,
    );
    if (stale) {
      problems.push(
        `${role}: wake channel predates the installed Coordination Kit; ` +
          "reconnect /mcp or restart the session",
      );
    }
  }
  return problems;
}

const SHELLS = new Set(["bash", "dash", "fish", "sh", "zsh"]);
const PANE_FIELDS = [
  "pane_id",
  "session_name",
  "window_name",
  "pane_dead",
  "pane_pid",
  "@session-role",
  "@session-harness",
  "@agent-thread-id",
  "pane_current_command",
];
const PANE_SEPARATOR = " | ";

export function missingTmuxServer(error: unknown): boolean {
  return /^(?:no server running|no sessions|error connecting to .* \(No such file or directory\))/m.test(
    String((error as { stderr?: unknown } | null)?.stderr),
  );
}

export function inspectPanes(all: ProcessInfo[], tmux: Tmux = runTmux): Pane[] {
  let output;
  try {
    output = tmux([
      "list-panes",
      "-a",
      "-F",
      // tmux sanitizes literal tabs in argv. Quoted fields cannot contain the separator.
      PANE_FIELDS.map((field) => `#{q:${field}}`).join(PANE_SEPARATOR),
    ]);
  } catch (error) {
    if (missingTmuxServer(error)) {
      return [];
    }
    throw new Error("tmux inspection unavailable", { cause: error });
  }
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const fields = line.includes("\t")
        ? line.split("\t")
        : line.split(PANE_SEPARATOR).map((field) => field.replace(/\\(.)/gu, "$1"));
      const [pane = "", session = "", name = "", dead, pid, role, harness, id, command = ""] =
        fields;
      if (fields.length !== PANE_FIELDS.length || !/^%\d+$/.test(pane)) {
        throw new Error("tmux returned an invalid pane inventory");
      }
      const descendants = new Set<number | undefined>([Number(pid)]);
      for (let size = -1; size !== descendants.size;) {
        size = descendants.size;
        all.filter((p) => descendants.has(p.ppid)).forEach((p) => descendants.add(p.pid));
      }
      return {
        pane,
        session,
        name,
        dead: dead === "1",
        shell: SHELLS.has(command),
        role,
        harness,
        id,
        frontends: all.filter((p) => descendants.has(p.pid) && p.harness),
      };
    });
}

export function observeRegisteredSessions(
  roleList: RoleList,
  settings: SessionSettings,
  ports: Ports = {},
  previousSession?: Session,
): Session[] {
  const roles = Object.keys(roleList.roles);
  if (!roles.length) {
    return [];
  }
  const all = (ports.processes ?? (() => processes("/proc", roleList.codexControlSocket)))();
  const panes = (ports.panes ?? inspectPanes)(all);
  return plan(
    roleList,
    {
      roles,
      includeUnbound: true,
      settings,
      previousSession,
    },
    panes,
    all,
  );
}
