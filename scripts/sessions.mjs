#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  loadLayout,
  readRegistry,
} from "@andornaut/coordination-kit/build/registry";
import { resolveCodexControlSocket } from "@andornaut/coordination-kit/build/shared";
import { withLauncherRegistry } from "./role-admission.mjs";
import {
  catalogHash,
  loadCatalog,
  renderBrief,
  roleContract,
} from "./role-catalog.mjs";
import { installedMessaging, probeBinary, roleTools } from "./role-tools.mjs";
import {
  appForRole,
  identity,
  launchArgs,
  plan,
  quote,
  sessionPublicRole,
  sessionStoredRole,
  windowName,
  verification,
} from "./session-plan.mjs";
import { readWorkspaceSettings } from "./workspace-settings.mjs";

export function controlSocket(env = process.env) {
  return resolveCodexControlSocket({ env }).path;
}

export function checkpointFor({ handoffsDir }, role) {
  return resolve(handoffsDir, role, "current.md");
}

export function startupBrief(
  layout,
  registry,
  catalog,
  slot,
  tools,
  held,
  write = false,
  settings,
) {
  const { root, config, registryFile, varDir } = layout;
  const roleKey = sessionStoredRole(slot);
  const workspaceScope = roleContract(catalog, roleKey).scope === "workspace";
  const app = appForRole(config, roleKey);
  const contacts = [];
  const unavailableContacts = [];
  for (const role of Object.keys(registry.roles).sort()) {
    const publicRole = sessionPublicRole(registry, role);
    try {
      const contactApp = appForRole(config, role);
      if (!workspaceScope && contactApp !== null && contactApp !== app)
        continue;
      const { harness, id, cwd, worktree } = plan(
        root,
        registry,
        { roles: [publicRole], config, settings },
        [],
        [],
      )[0];
      contacts.push({
        role: publicRole,
        harness,
        id,
        cwd,
        worktree,
        checkpoint: checkpointFor(
          layout,
          registry.roles[role].storedRole ?? role,
        ),
      });
    } catch {
      unavailableContacts.push(publicRole);
    }
  }
  const text =
    "Orientation only. Preserve native questions, WIP and independent holds.\n" +
    renderBrief(catalog, {
      root,
      role: slot.role,
      roleKey,
      harness: slot.harness,
      id: slot.id,
      cwd: slot.cwd,
      worktree: slot.worktree,
      registryFile,
      registryRevision: registry.revision,
      checkpoint: checkpointFor(
        layout,
        registry.roles[roleKey].storedRole ?? roleKey,
      ),
      held,
      contacts,
      tools: tools.capabilities,
    }) +
    (unavailableContacts.length
      ? `Unavailable registry contacts: ${unavailableContacts.join(", ")}. Use supported owner reconciliation.\n`
      : "");
  const hash = createHash("sha256").update(text).digest("hex");
  const briefsDir = resolve(varDir, "session-briefs");
  const path = resolve(briefsDir, `${slot.id}-${hash}.md`);
  if (write) {
    for (const directory of [varDir, briefsDir]) {
      if (existsSync(directory)) {
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.uid !== process.getuid())
          throw new Error("Brief directory is not an owned directory");
      } else mkdirSync(directory, { mode: 0o700 });
    }
    if (existsSync(path)) {
      const stat = lstatSync(path);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid() ||
        readFileSync(path, "utf8") !== text
      )
        throw new Error("Brief file is not an exact owned match");
    } else writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  }
  return {
    path,
    hash,
    catalogHash: catalogHash(catalog),
    authority: "orientation-only",
  };
}

export function orientationId(slot, brief) {
  const bytes = createHash("sha256")
    .update(
      JSON.stringify([
        "role-orientation",
        sessionStoredRole(slot),
        slot.harness,
        slot.id,
        brief.hash,
      ]),
    )
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function orientationOutcome(id, sent) {
  return {
    id,
    state: sent.message?.state ?? "unknown",
    senderVerification: sent.message?.senderVerification ?? "unknown",
    wake: sent.wake?.status ?? "unknown",
    handling: "unverified",
  };
}

export function queueOrientation(
  root,
  slot,
  brief,
  invoke = (args) =>
    JSON.parse(
      execFileSync(process.execPath, args, {
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 65536,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ),
) {
  const id = orientationId(slot, brief);
  try {
    const messaging = installedMessaging(root);
    if (messaging.status !== "available") throw new Error(messaging.reason);
    // msg send stores the brief before attempting the guarded wake.
    const sent = invoke([
      messaging.cli,
      "--root",
      root,
      "msg",
      "send",
      id,
      "--to",
      slot.role,
      "--body-file",
      brief.path,
    ]);
    return orientationOutcome(id, sent);
  } catch {
    return {
      id,
      state: "unavailable",
      handling: "unverified",
      reason: "The store send outcome is unverified",
      nextAction: `Check coordination-kit msg status ${id} with the canonical coordinator root before any retry`,
    };
  }
}

export async function sendSelectedOrientation(access, slot, brief) {
  const id = orientationId(slot, brief);
  if (!access.sendOrientation)
    return {
      id,
      state: "not-sent",
      reason: "Selected orientation requires the admitted native owner path",
    };
  try {
    const body = readFileSync(brief.path, "utf8");
    if (createHash("sha256").update(body).digest("hex") !== brief.hash)
      throw new Error("Orientation artifact changed");
    const sent = await access.sendOrientation(slot, id, body);
    return orientationOutcome(id, sent);
  } catch {
    return {
      id,
      state: "unavailable",
      handling: "unverified",
      reason: "The admitted send outcome is unverified",
      nextAction: `Check admitted message status for ${id} before any retry`,
    };
  }
}
const run = (args) =>
  execFileSync("tmux", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export async function resumeLock(path, action) {
  const fd = openSync(path, "a", 0o600);
  try {
    // flock's duplicated descriptor shares this open-file description until close/exit.
    try {
      execFileSync("flock", ["--nonblock", "3"], {
        stdio: ["ignore", "pipe", "pipe", fd],
      });
    } catch {
      throw new Error(
        "Resume lock unavailable: another helper is active, or flock is unavailable",
      );
    }
    return await action();
  } finally {
    closeSync(fd);
  }
}

// Launch readback is bounded to eight local checks after the first snapshot.
// No native requests or writes occur while waiting for the launched pane.
async function observeStartup(launched, observe, wait = delay) {
  let observed = await observe();
  for (
    let checks = 0;
    checks < 8 &&
    observed &&
    observed.state !== "live" &&
    (observed.state !== "dead" || observed.shell) &&
    (!observed.pane || observed.pane === launched.pane);
    checks++
  ) {
    await wait(250);
    observed = await observe();
  }
  return observed;
}

export function roleChannel({ root, varDir }, write, slot, server) {
  if (slot.harness !== "claude" || server === undefined) return slot;
  const messaging = installedMessaging(root);
  if (messaging.status !== "available") throw new Error(messaging.reason);
  const frontendsDir = resolve(varDir, "session-frontends");
  const path = resolve(frontendsDir, `${slot.id}.mcp.json`);
  const content = `${JSON.stringify(
    {
      mcpServers: {
        [server]: {
          command: process.execPath,
          args: [
            messaging.cli,
            "--root",
            root,
            "claude",
            "channel",
            "--conversation",
            slot.id,
          ],
        },
      },
    },
    null,
    2,
  )}\n`;
  if (existsSync(path)) {
    const stat = lstatSync(path);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid() ||
      readFileSync(path, "utf8") !== content
    ) {
      throw new Error(
        "Claude role channel configuration is not an exact owned match",
      );
    }
  } else if (write) {
    mkdirSync(frontendsDir, { recursive: true });
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  }
  return { ...slot, channelConfig: path, channelServer: server };
}

export function markPane(slot, handoffMarker, tmux = run) {
  for (const [key, value] of Object.entries({
    "game-session-role": sessionStoredRole(slot),
    "game-session-harness": slot.harness,
    "agent-thread-id": slot.id,
    "game-session-marker": slot.marker,
    ...(handoffMarker ? { "game-handoff-marker": handoffMarker } : {}),
  })) {
    tmux(["set-option", "-p", "-t", slot.pane, `@${key}`, value]);
  }
}

export function sortWindows(registry, config, slot, tmux = run, settings) {
  const rows = tmux([
    "list-panes",
    "-s",
    "-t",
    slot.session,
    "-F",
    "#{window_id}\t#{window_index}\t#{window_name}\t#{@game-session-role}\t#{@game-session-harness}",
  ]);
  const groups = new Map();
  for (const line of rows.split("\n").filter(Boolean)) {
    const [id, index, name, role, harness] = line.split("\t");
    const known =
      Object.hasOwn(registry.roles, role ?? "") &&
      windowName(config, role, settings, sessionPublicRole(registry, role)) ===
        name &&
      harness === slot.harness;
    const item = groups.get(id) ?? {
      id,
      index: Number(index),
      name,
      known: true,
    };
    item.known &&= known;
    groups.set(id, item);
  }
  const current = [...groups.values()]
    .filter((w) => w.known)
    .sort((a, b) => a.index - b.index);
  if (new Set(current.map((w) => w.name)).size !== current.length) return;
  const desired = [...current].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (let i = 0; i < current.length; i++) {
    const other = current.findIndex((w) => w.id === desired[i].id);
    if (i !== other) {
      tmux(["swap-window", "-s", desired[i].id, "-t", current[i].id]);
      [current[i], current[other]] = [current[other], current[i]];
    }
  }
}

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

export function inspectPanes(all, tmux = run) {
  let output;
  try {
    output = tmux([
      "list-panes",
      "-a",
      "-F",
      "#{pane_id}\t#{session_name}\t#{window_name}\t#{pane_dead}\t#{pane_pid}\t#{@game-session-role}\t#{@game-session-harness}\t#{@agent-thread-id}\t#{pane_current_command}",
    ]);
  } catch (error) {
    if (/no server running|no sessions/.test(String(error.stderr))) return [];
    throw new Error("tmux inspection unavailable");
  }
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [pane, session, name, dead, pid, role, harness, id, command] =
        line.split("\t");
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

export function resumeSlot(slot, socket, handoffMarker, tmux = run) {
  if (slot.state === "live") {
    if (slot.missingMarkers) markPane(slot, handoffMarker, tmux);
    return {
      ...slot,
      action: slot.missingMarkers ? "markers-repaired" : "preserved",
    };
  }
  if (!["missing", "dead"].includes(slot.state))
    throw new Error(`${slot.role}: ${slot.reason}`);
  // Quote every token, including the working directory and exact native ID.
  const launch = [
    "env",
    `CODEX_CONTROL_SOCKET=${socket}`,
    ...launchArgs(slot, socket),
  ]
    .map(quote)
    .join(" ");
  // Preserve early trust/authentication exits for inspection without answering dialogs.
  const command = `tmux set-option -p -t "$TMUX_PANE" remain-on-exit on && exec ${launch}`;
  let pane = slot.pane;
  if (slot.state === "dead") {
    // -k replaces only an idle shell left in an exact slot.
    tmux([
      "respawn-pane",
      ...(slot.shell ? ["-k"] : []),
      "-t",
      pane,
      "-c",
      slot.cwd,
      command,
    ]);
  } else {
    let sessions;
    try {
      sessions = tmux(["list-sessions", "-F", "#{session_name}"]).split("\n");
    } catch (error) {
      if (!/no server running|no sessions/.test(String(error.stderr)))
        throw error;
      sessions = [];
    }
    pane = tmux(
      sessions.includes(slot.session)
        ? [
            "new-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            `${slot.session}:`,
            "-n",
            slot.name,
            "-c",
            slot.cwd,
            command,
          ]
        : [
            "new-session",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-s",
            slot.session,
            "-n",
            slot.name,
            "-c",
            slot.cwd,
            command,
          ],
    );
  }
  markPane({ ...slot, pane }, handoffMarker, tmux);
  tmux(["set-option", "-w", "-t", pane, "automatic-rename", "off"]);
  tmux(["set-option", "-w", "-t", pane, "allow-rename", "off"]);
  return { ...slot, pane, action: "resume-requested" };
}

const sessionCommands = {
  plan: "Inspect registered session slots and report blockers.",
  check: "Inspect registered session slots and exit 1 if there are blockers.",
  brief: "Write the selected roles' startup briefs.",
  resume: "Preserve live slots and start eligible missing or dead slots.",
};

const sessionOptions = {
  role: {
    parser: { type: "string", multiple: true },
    value: "ROLE",
    description:
      "Select a registered role. Plan and check default to all roles.",
  },
  root: {
    parser: { type: "string" },
    value: "PATH",
    description:
      "Select the coordinator checkout. Defaults to the current directory.",
  },
  harness: {
    parser: { type: "string" },
    value: "codex|claude",
    description: "Select a harness. A different target requires --held.",
  },
  held: {
    parser: { type: "boolean" },
    description: "Prepare a held slot without sending a startup brief.",
  },
  "runner-pid": {
    parser: { type: "string", multiple: true },
    value: "PID",
    description:
      "Inspect a resident's socket configuration. Repeat for multiple residents.",
  },
  dispatch: {
    parser: { type: "boolean" },
    command: "brief",
    description: "Send the brief after verifying the exact live owner.",
  },
  new: {
    parser: { type: "boolean" },
    command: "resume",
    description: "Create the registered Claude conversation by its exact ID.",
  },
  "handoff-marker": {
    parser: { type: "string" },
    command: "resume",
    value: "TEXT",
    description: "Record the original handoff marker on the pane.",
  },
  help: {
    parser: { type: "boolean", short: "h" },
    description: "Show general or command-specific help.",
  },
};

function sessionHelp(command) {
  const scope =
    command === "brief" || command === "resume"
      ? "--role ROLE"
      : "[--role ROLE]";
  const usage = command
    ? `Usage: sessions.mjs ${command} ${scope} [options]`
    : "Usage: sessions.mjs COMMAND [--role ROLE] [options]";
  const summary = command
    ? [sessionCommands[command]]
    : [
        "Commands:",
        ...Object.entries(sessionCommands).map(
          ([name, description]) => `  ${name.padEnd(8)} ${description}`,
        ),
        "",
        "Run sessions.mjs COMMAND --help for command-specific options.",
      ];
  const options = Object.entries(sessionOptions)
    .filter(([, option]) => !option.command || option.command === command)
    .map(([name, { parser, value, description }]) => {
      const flag = parser.short ? `-${parser.short}, --${name}` : `--${name}`;
      const label = value ? `${flag} ${value}` : flag;
      return `  ${label.padEnd(24)} ${description}`;
    });
  return [usage, "", ...summary, "", "Options:", ...options].join("\n");
}

export async function main(
  ports = {},
  argv = process.argv.slice(2),
  owner,
  expectedRevision,
) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: Object.fromEntries(
      Object.entries(sessionOptions).map(([name, { parser }]) => [
        name,
        parser,
      ]),
    ),
  });
  const [command] = positionals;
  if (values.help && positionals.length === 0) {
    (ports.output ?? console.log)(sessionHelp());
    return;
  }
  if (positionals.length !== 1 || !Object.hasOwn(sessionCommands, command))
    throw new Error(
      "Usage: sessions.mjs plan|check|brief|resume [--role ROLE] [options]. Run sessions.mjs --help for options.",
    );
  for (const [name, option] of Object.entries(sessionOptions)) {
    if (
      values[name] !== undefined &&
      option.command &&
      command !== option.command
    )
      throw new Error(`--${name} is supported only with ${option.command}`);
  }
  if (values.help) {
    (ports.output ?? console.log)(sessionHelp(command));
    return;
  }
  if (
    !values.role?.length &&
    (command === "brief" ||
      command === "resume" ||
      values.harness ||
      values.held)
  )
    throw new Error("Select at least one --role");
  const root = realpathSync(values.root ?? process.cwd());
  const layout = (ports.loadLayout ?? loadLayout)(root);
  return withLauncherRegistry(
    root,
    owner,
    () => readRegistry(layout),
    (registryAccess) =>
      runSessions(
        ports,
        layout,
        values,
        command,
        registryAccess,
        expectedRevision,
      ),
  );
}

async function runSessions(
  ports,
  layout,
  values,
  command,
  access,
  expectedRevision,
) {
  const { root } = layout;
  const socketPath = controlSocket();
  const registry = await access.read(expectedRevision);
  const catalog = loadCatalog(root);
  const { sessions: settings } = (
    ports.readWorkspaceSettings ?? readWorkspaceSettings
  )(root);
  const options = {
    roles:
      values.role ??
      Object.keys(registry.roles).map((role) =>
        sessionPublicRole(registry, role),
      ),
    includeUnbound: !values.role,
    harness: values.harness,
    held: values.held ?? false,
    config: layout.config,
    settings,
  };
  if (expectedRevision !== undefined && registry.revision !== expectedRevision)
    throw new Error("Registry changed; re-plan");
  const exactRegistry = async () => {
    try {
      const current = await access.read(registry.revision);
      return current.revision === registry.revision ? current : null;
    } catch (error) {
      if (error.code === "successor-registry-revision") return null;
      throw error;
    }
  };
  const snapshot = async () => {
    const all = (ports.processes ?? (() => processes("/proc", socketPath)))();
    const panes = (ports.panes ?? inspectPanes)(all);
    const current = await exactRegistry();
    return current ? plan(root, current, options, panes, all) : null;
  };
  let slots = await snapshot();
  if (!slots) throw new Error("Registry changed; re-plan");
  const sendOrientation = (slot, brief) =>
    access.selected
      ? sendSelectedOrientation(access, slot, brief)
      : queueOrientation(root, slot, brief, ports.message);
  if (values.new && slots.some((slot) => slot.harness !== "claude"))
    throw new Error("--new creates only Claude conversations");
  const probes = new Map();
  const probe = (binary, args) => {
    const key = JSON.stringify([binary, args]);
    if (!probes.has(key)) probes.set(key, probeBinary(binary, args));
    return probes.get(key);
  };
  const toolReports = new Map(
    slots.map((slot) => [
      slot.role,
      (ports.tools ?? roleTools)(
        root,
        slot,
        roleContract(catalog, sessionStoredRole(slot)),
        {
          probe,
        },
      ),
    ]),
  );
  slots = slots.map((slot) => ({
    ...slot,
    tools: toolReports.get(slot.role),
    brief: slot.id
      ? startupBrief(
          layout,
          registry,
          catalog,
          slot,
          toolReports.get(slot.role),
          options.held,
          command === "brief",
          settings,
        )
      : null,
  }));
  const available = await (ports.socketAvailable ?? socketAvailable)(
    socketPath,
  );
  const runners = (values["runner-pid"] ?? []).map((pid) => runnerSocket(pid));
  const issues = slots
    .filter((s) => s.state === "blocked")
    .map((s) => `${s.role}: ${s.reason}`);
  for (const slot of slots)
    issues.push(...toolReports.get(slot.role).launchIssues);
  for (const slot of slots)
    if (
      slot.state === "live" &&
      !slot.remoteRequested &&
      (slot.harness === "codex" || settings.remoteControl)
    )
      issues.push(
        `${slot.role}: live frontend lacks matching remote configuration; preserved`,
      );
  for (const slot of slots)
    if (!existsSync(slot.cwd) || !existsSync(slot.worktree))
      issues.push(`${slot.role}: registered root or worktree missing`);
  for (const slot of slots.filter((s) => s.id && s.state !== "live")) {
    if (
      access.selected &&
      slot.harness === "claude" &&
      settings.claudeChannel
    ) {
      issues.push(
        `${slot.role}: selected Claude launch requires the admitted channel owner path`,
      );
      continue;
    }
    try {
      roleChannel(layout, false, slot, settings.claudeChannel);
    } catch (error) {
      issues.push(error.message);
    }
  }
  if (
    (slots.some((s) => s.harness === "codex") || runners.length) &&
    !available
  )
    issues.push("Managed Codex control socket unavailable");
  if (runners.some((r) => !r.matching))
    issues.push(
      "Resident runner socket configuration unavailable or mismatched",
    );
  if (command === "brief" && values.dispatch) {
    for (const [index, slot] of slots.entries()) {
      const fresh = (await snapshot())?.find(
        (candidate) => candidate.role === slot.role,
      );
      const eligible =
        !options.held &&
        (slot.harness !== "codex" || available) &&
        issues.length === 0 &&
        fresh?.state === "live" &&
        fresh.remoteRequested &&
        fresh.harness === fresh.effectiveHarness &&
        fresh.id === slot.id &&
        catalogHash(loadCatalog(root)) === catalogHash(catalog);
      slots[index] = {
        ...slot,
        observedState: fresh?.state ?? "unverified",
        orientation: eligible
          ? await sendOrientation(fresh, slot.brief)
          : {
              id: orientationId(slot, slot.brief),
              state: "not-sent",
              reason: options.held
                ? "HOLD preparation is artifact-only"
                : "Fresh exact live effective owner, matching remote configuration, Codex socket for Codex owners and unchanged registry/catalog required",
            },
      };
    }
  }
  if (command === "resume") {
    if (issues.length) throw new Error(issues.join("; "));
    const currentCatalog = () =>
      catalogHash(loadCatalog(root)) === catalogHash(catalog);
    const lockPath = resolve(layout.varDir, "session-resume.lock");
    await resumeLock(lockPath, async () => {
      for (const slot of slots) {
        let fresh = (await snapshot())?.find((s) => s.role === slot.role);
        if (!fresh) throw new Error("Registry changed; re-plan");
        if (!currentCatalog()) throw new Error("Role catalog changed; re-plan");
        if (
          access.selected &&
          settings.claudeChannel &&
          fresh.harness === "claude" &&
          fresh.state !== "live"
        )
          throw new Error(
            `${fresh.role}: selected Claude launch requires the admitted channel owner path`,
          );
        const brief = startupBrief(
          layout,
          registry,
          catalog,
          fresh,
          toolReports.get(slot.role),
          options.held,
          true,
          settings,
        );
        if (fresh.state !== "live")
          fresh = roleChannel(layout, true, fresh, settings.claudeChannel);
        const result = resumeSlot(
          values.new ? { ...fresh, create: true } : fresh,
          socketPath,
          values["handoff-marker"],
          ports.tmux ?? run,
        );
        if (fresh.state === "missing")
          sortWindows(
            registry,
            layout.config,
            fresh,
            ports.tmux ?? run,
            settings,
          );
        const observe = async () => {
          const observed = (await snapshot())?.find(
            (s) => s.role === slot.role,
          );
          return currentCatalog() ? observed : undefined;
        };
        const started = result.action === "resume-requested" && !options.held;
        const observed = started
          ? await observeStartup(result, observe, ports.startupWait)
          : await observe();
        const orientation =
          started &&
          observed?.state === "live" &&
          observed.pane === result.pane &&
          observed.id === fresh.id &&
          observed.harness === fresh.harness &&
          observed.harness === observed.effectiveHarness &&
          observed.remoteRequested &&
          (await exactRegistry()) &&
          currentCatalog()
            ? await sendOrientation(observed, brief)
            : {
                id: orientationId(fresh, brief),
                state: "not-sent",
                reason: options.held
                  ? "HOLD preparation is artifact-only"
                  : started
                    ? "Fresh frontend or unchanged binding could not be verified"
                    : "Existing owner preserved",
                ...(started && !access.selected
                  ? {
                      nextAction: `Verify the exact live binding, then run node scripts/sessions.mjs brief --dispatch --role ${slot.role} from the coordinator checkout`,
                    }
                  : {}),
              };
        slots = slots.map((s) =>
          s.role === slot.role
            ? {
                ...result,
                tools: toolReports.get(slot.role),
                brief,
                orientation,
                observedState: observed?.state ?? "unverified",
              }
            : s,
        );
      }
    });
  }
  (ports.output ?? console.log)(
    JSON.stringify(
      {
        revision: registry.revision,
        verification,
        socket: { path: socketPath, available },
        runners,
        slots,
        issues,
      },
      null,
      2,
    ),
  );
  if (command === "check" && issues.length) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
