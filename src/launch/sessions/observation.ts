import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";

import type { ControlSocket } from "../../adapters/shared/endpoints.ts";
import { macDirectories, macProcesses } from "../../adapters/shared/macProcess.ts";
import { macName, processIdentity } from "../../adapters/shared/process.ts";
import type { SessionList } from "../coordination.ts";
import { missingTmuxServer, runTmux, unquoteField } from "../panes/tmux.ts";
import { observePiRoam } from "../pi/roam.ts";
import { sessionEntry } from "../sessionList.ts";
import type { Pane, ProcessInfo, Session, SessionSettings, SystemPorts, Tmux } from "../types.ts";
import { identity, plan } from "./plan.ts";

const errorCode = (error: unknown): string | undefined =>
  (error as NodeJS.ErrnoException | null)?.code;

function processField<T>(path: string, read: () => T): T | null | undefined {
  try {
    return read();
  } catch (error) {
    const code = errorCode(error);
    if (code === "ESRCH") {
      return null;
    }
    if (code !== "ENOENT") {
      return undefined;
    }
    try {
      lstatSync(path);
    } catch (parentError) {
      if (["ENOENT", "ESRCH"].includes(errorCode(parentError) ?? "")) {
        return null;
      }
    }
    return undefined;
  }
}

/** The harness whose frontend goes by the name NAME. */
const harnessOf = (name: string): string | null =>
  name === "vibe-rs" ? "vibe" : ["claude", "codex", "grok", "pi"].includes(name) ? name : null;

export function processes(proc: string, socket: ControlSocket): ProcessInfo[] {
  const all: ProcessInfo[] = [];
  for (const pid of readdirSync(proc).filter((p) => /^\d+$/.test(p))) {
    const path = `${proc}/${pid}`;
    const stat = processField(path, () => readFileSync(`${path}/stat`, "utf8"));
    if (stat == null) {
      continue;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(fields[1]);
    const startTime = fields[19];
    const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    const entry = { pid: Number(pid), ppid };
    const exited = fields[0] === "Z";
    const harness = harnessOf(comm);
    if (!harness || exited) {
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
        ? { harness, unreadable: "command line" }
        : identity(socket, cmdline.split("\0").filter(Boolean));
    all.push({
      ...entry,
      ...frontend,
      ...(typeof startTime === "string" && /^\d+$/.test(startTime) ? { startTime } : {}),
      ...(cwd === undefined ? { unreadable: "working directory" } : { cwd }),
    });
  }
  return all;
}

/** As processes, from the table of macOS. */
function processesOfMac(socket: ControlSocket): ProcessInfo[] {
  const table = macProcesses().map((found) => ({ ...found, harness: harnessOf(macName(found)) }));
  const frontends = table.filter(({ exited, harness }) => harness !== null && !exited);
  const directories = macDirectories(frontends.map(({ pid }) => pid));
  return table.flatMap(({ argv, exited, harness, parent, pid, startTime }): ProcessInfo[] => {
    const entry = { pid, ppid: parent };
    if (harness === null || exited) {
      return [entry];
    }
    const cwd = directories.get(pid);
    // A process that ended meanwhile has none either.
    if (cwd === undefined && processIdentity(pid) === null) {
      return [];
    }
    return [
      {
        ...entry,
        ...identity(socket, argv),
        startTime,
        ...(cwd === undefined ? { unreadable: "working directory" } : { cwd }),
      },
    ];
  });
}

/** The process table now. */
export const readProcesses = (
  ports: Pick<SystemPorts, "processes">,
  { codexControlSocket }: Pick<SessionList, "codexControlSocket">,
): ProcessInfo[] =>
  (
    ports.processes ??
    (() =>
      process.platform === "darwin"
        ? processesOfMac(codexControlSocket)
        : processes("/proc", codexControlSocket))
  )();

const SHELLS = new Set(["bash", "dash", "fish", "sh", "zsh"]);
const PANE_FIELDS = [
  "pane_id",
  "session_name",
  "window_name",
  "pane_dead",
  "pane_pid",
  "@session-name",
  "@session-harness",
  "@session-conversation",
  "pane_current_command",
  "@session-marker",
  "pane_title",
];
const PANE_SEPARATOR = " | ";

/**
 * The outermost harness processes from PID down. A harness that one of them started, such as in a
 * test that its agent runs, is not a frontend of the pane.
 */
function frontendsOf(all: ProcessInfo[], pid: number): ProcessInfo[] {
  const process = all.find((p) => p.pid === pid);
  if (process?.harness) {
    return [process];
  }
  return all
    .filter((p) => p.ppid === pid)
    .flatMap((child) => (child.pid === undefined ? [] : frontendsOf(all, child.pid)));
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
    // Without tmux on this machine there is no pane either.
    if (missingTmuxServer(error) || errorCode(error) === "ENOENT") {
      return [];
    }
    const { message, stderr } = error as { message?: unknown; stderr?: unknown };
    const detail = String(stderr ?? "").trim() || String(message);
    throw new Error(`tmux inspection unavailable: ${detail}`, { cause: error });
  }
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const fields = line.split(PANE_SEPARATOR).map(unquoteField);
      const [
        pane = "",
        tmuxSession = "",
        window = "",
        dead,
        pid,
        name,
        harness,
        conversation,
        command = "",
        marker = "",
        title = "",
      ] = fields;
      if (fields.length !== PANE_FIELDS.length || !/^%\d+$/.test(pane)) {
        throw new Error("tmux returned an invalid pane inventory");
      }
      return {
        pane,
        tmuxSession,
        window,
        dead: dead === "1",
        shell: SHELLS.has(command),
        name,
        harness,
        conversation,
        marker,
        title,
        frontends: frontendsOf(all, Number(pid)),
      };
    });
}

/** The sessions NAMES of SESSION-LIST as the process table, tmux and Pi Roam show them now. */
export function observeSessions(
  sessionList: SessionList,
  settings: SessionSettings,
  ports: SystemPorts,
  names: string[],
): Session[] {
  if (!names.length) {
    return [];
  }
  const inServer = (name: string) => sessionList.sessions[name]?.harness === "pi-roam";
  const entries = names.filter(inServer).map((name) => sessionEntry(sessionList, name));
  const served = entries.length ? observePiRoam(ports, settings, sessionList.root, entries) : [];
  if (served.length === names.length) {
    return served;
  }
  const all = readProcesses(ports, sessionList);
  const panes = (ports.panes ?? inspectPanes)(all);
  const inPanes = names.filter((name) => !inServer(name));
  const found = [...served, ...plan(sessionList, { names: inPanes, settings }, panes, all)];
  return names.map((name) => found.find((session) => session.name === name)!);
}
