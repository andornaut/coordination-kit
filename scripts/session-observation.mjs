import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { resolveCodexControlSocket } from "@andornaut/coordination-kit/build/shared";
import { identity, plan, sessionPublicRole } from "./session-plan.mjs";

export function controlSocket(env = process.env) {
  return resolveCodexControlSocket({ env }).path;
}

export const runTmux = (args) =>
  execFileSync("tmux", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function processField(path, read) {
  try {
    return read();
  } catch (error) {
    if (error.code === "ESRCH") return null;
    if (error.code === "ENOENT") {
      try {
        lstatSync(path);
      } catch (parentError) {
        if (["ENOENT", "ESRCH"].includes(parentError.code)) return null;
      }
    }
    return undefined;
  }
}

export function processes(proc = "/proc", socket = controlSocket()) {
  const all = [];
  for (const pid of readdirSync(proc).filter((p) => /^\d+$/.test(p))) {
    const path = `${proc}/${pid}`;
    const stat = processField(path, () => readFileSync(`${path}/stat`, "utf8"));
    if (stat == null) continue;
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    const process = { pid: Number(pid), ppid };
    if (!["codex", "claude"].includes(comm)) {
      all.push(process);
      continue;
    }
    const cmdline = processField(path, () =>
      readFileSync(`${path}/cmdline`, "utf8"),
    );
    if (cmdline === null) continue;
    const cwd = processField(path, () => readlinkSync(`${path}/cwd`));
    if (cwd === null) continue;
    const frontend =
      cmdline === undefined
        ? { harness: comm, unreadable: "command line" }
        : identity(socket, cmdline.split("\0").filter(Boolean));
    all.push({
      ...process,
      ...frontend,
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
  "@game-session-role",
  "@game-session-harness",
  "@agent-thread-id",
  "pane_current_command",
];
const PANE_SEPARATOR = " | ";

export function missingTmuxServer(error) {
  return /^(?:no server running|no sessions|error connecting to .* \(No such file or directory\))/m.test(
    String(error.stderr),
  );
}

export function inspectPanes(all, tmux = runTmux) {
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
    if (missingTmuxServer(error)) return [];
    throw new Error("tmux inspection unavailable");
  }
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const fields = line.includes("\t")
        ? line.split("\t")
        : line
            .split(PANE_SEPARATOR)
            .map((field) => field.replace(/\\(.)/gu, "$1"));
      const [pane, session, name, dead, pid, role, harness, id, command] =
        fields;
      if (fields.length !== PANE_FIELDS.length || !/^%\d+$/.test(pane))
        throw new Error("tmux returned an invalid pane inventory");
      const descendants = new Set([Number(pid)]);
      for (let size = -1; size !== descendants.size;) {
        size = descendants.size;
        all
          .filter((p) => descendants.has(p.ppid))
          .forEach((p) => descendants.add(p.pid));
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

export function observeRegisteredSlots(
  layout,
  registry,
  settings,
  ports = {},
  previousSlot,
) {
  const roles = Object.keys(registry.roles);
  if (!roles.length) return [];
  const all = (ports.processes ?? processes)();
  const panes = (ports.panes ?? inspectPanes)(all);
  return plan(
    layout.root,
    registry,
    {
      roles: roles.map((role) => sessionPublicRole(registry, role)),
      includeUnbound: true,
      config: layout.config,
      settings,
      previousSlot,
    },
    panes,
    all,
  );
}

export async function socketAvailable(path) {
  return new Promise((resolveResult) => {
    const client = createConnection(path);
    const finish = (available) => {
      client.destroy();
      resolveResult(available);
    };
    client.setTimeout(1000, () => finish(false));
    client.once("connect", () => finish(true));
    client.once("error", () => finish(false));
  });
}

export function runnerSocket(pid, expected = controlSocket(), proc = "/proc") {
  if (!/^[1-9]\d*$/.test(String(pid))) throw new Error("Invalid --runner-pid");
  try {
    // No other environment fields leave this function.
    const entry = readFileSync(`${proc}/${pid}/environ`)
      .toString()
      .split("\0")
      .find((value) => value.startsWith("CODEX_CONTROL_SOCKET="));
    return {
      pid: Number(pid),
      readable: true,
      present: entry !== undefined,
      matching: entry === `CODEX_CONTROL_SOCKET=${expected}`,
    };
  } catch {
    return {
      pid: Number(pid),
      readable: false,
      present: false,
      matching: false,
    };
  }
}
