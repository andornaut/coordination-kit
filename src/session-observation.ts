import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";

import { isHarness, sessionEntry } from "./coordination-cli.ts";
import { observePiRoam } from "./pi-roam.ts";
import { identity, plan } from "./session-plan.ts";
import type {
  CrewList,
  Pane,
  Ports,
  ProcessInfo,
  Session,
  SessionSettings,
  Tmux,
} from "./types.ts";

export const runTmux: Tmux = (args) =>
  execFileSync("tmux", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).replace(/\r?\n$/u, "");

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

// A null socket marks every Codex frontend as lacking the managed remote endpoint.
export function processes(proc: string, socket: string | null): ProcessInfo[] {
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
    const harness =
      comm === "vibe-rs"
        ? "mistral"
        : isHarness(comm) && comm !== "mistral" && comm !== "pi-roam"
          ? comm
          : null;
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

/** The process table now. */
export const readProcesses = (
  ports: Pick<Ports, "processes">,
  { codexControlSocket }: Pick<CrewList, "codexControlSocket">,
): ProcessInfo[] => (ports.processes ?? (() => processes("/proc", codexControlSocket)))();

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
      const descendants = new Set<number | undefined>([Number(pid)]);
      for (let size = -1; size !== descendants.size;) {
        size = descendants.size;
        all.filter((p) => descendants.has(p.ppid)).forEach((p) => descendants.add(p.pid));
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
        frontends: all.filter((p) => descendants.has(p.pid) && p.harness),
      };
    });
}

/** The sessions NAMES of CREW-LIST as the process table, tmux and Pi Roam show them now. */
export function observeSessions(
  crewList: CrewList,
  settings: SessionSettings,
  ports: Ports,
  names: string[],
): Session[] {
  if (!names.length) {
    return [];
  }
  const inServer = (name: string) => crewList.sessions[name]?.harness === "pi-roam";
  const entries = names.filter(inServer).map((name) => sessionEntry(crewList, name));
  const served = entries.length ? observePiRoam(ports, crewList, settings, entries) : [];
  if (served.length === names.length) {
    return served;
  }
  const all = readProcesses(ports, crewList);
  const panes = (ports.panes ?? inspectPanes)(all);
  const inPanes = names.filter((name) => !inServer(name));
  const found = [...served, ...plan(crewList, { names: inPanes, settings }, panes, all)];
  return names.map((name) => found.find((session) => session.name === name)!);
}
