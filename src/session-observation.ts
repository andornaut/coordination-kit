import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";

import { isHarness } from "./coordination-cli.ts";
import { identity, plan, type PlanOptions } from "./session-plan.ts";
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
    const harness =
      comm === "vibe-rs" ? "mistral" : isHarness(comm) && comm !== "mistral" ? comm : null;
    if (!harness) {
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
      ...(harness === "mistral" && typeof startTime === "string" && /^\d+$/.test(startTime)
        ? { startTime }
        : {}),
      ...(cwd === undefined ? { unreadable: "working directory" } : { cwd }),
    });
  }
  return all;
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
        session = "",
        name = "",
        dead,
        pid,
        role,
        harness,
        id,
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
        session,
        name,
        dead: dead === "1",
        shell: SHELLS.has(command),
        role,
        harness,
        id,
        marker,
        title,
        frontends: all.filter((p) => descendants.has(p.pid) && p.harness),
      };
    });
}

export function observeRegisteredSessions(
  roleList: RoleList,
  settings: SessionSettings,
  ports: Ports = {},
  previousSession?: Session,
  target: Pick<PlanOptions, "fresh" | "harness"> = {},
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
      ...target,
    },
    panes,
    all,
  );
}
