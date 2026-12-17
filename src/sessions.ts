import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  errorMessage,
  failingRoles,
  readRoleList,
  resolveAddresses,
  roleCheck,
  roleCheckBlock,
  roleEntry,
  wakeControl,
  workspaceLayout,
} from "./coordination-cli.ts";
import { deliveryDiagnostics } from "./delivery-runner.ts";
import { catalogHash, roleContract } from "./role-catalog.ts";
import { installedMessaging, probeBinary, roleTools } from "./role-tools.ts";
import { orientationId, queueOrientation, startupBrief } from "./session-brief.ts";
import { inspectPanes, missingTmuxServer, processes, runTmux } from "./session-observation.ts";
import { launchArgs, plan, quote, verification, windowName } from "./session-plan.ts";
import type {
  Brief,
  Layout,
  Ports,
  Request,
  RoleCheckResult,
  RoleList,
  Session,
  SessionSettings,
  Sleep,
  Tmux,
  ToolResult,
  ToolSummary,
} from "./types.ts";
import { loadCatalog, readWorkspaceSettings } from "./workspace-settings.ts";

// flock --nonblock exits 1 when another descriptor holds the lock.
const FLOCK_CONFLICT = 1;

/** The error for a failed `flock`: contention, a missing flock, or another flock failure. */
export function lockFailure(path: string, error: unknown): Error {
  const { code, status, stderr } = error as NodeJS.ErrnoException & {
    status?: number | null;
    stderr?: Buffer | string;
  };
  if (status === FLOCK_CONFLICT) {
    return new Error(`Resume lock unavailable: another Workspace Kit command holds ${path}`);
  }
  if (code === "ENOENT") {
    return new Error("Resume lock failed: flock is not installed or not on PATH");
  }
  const detail = String(stderr ?? "").trim() || errorMessage(error);
  return new Error(`Resume lock failed: flock could not lock ${path}: ${detail}`);
}

export async function resumeLock<T>(path: string, action: () => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    // flock's duplicated descriptor shares this open-file description until close/exit.
    try {
      execFileSync("flock", ["--nonblock", "3"], {
        stdio: ["ignore", "pipe", "pipe", fd],
      });
    } catch (error) {
      throw lockFailure(path, error);
    }
    return await action();
  } finally {
    closeSync(fd);
  }
}

// Launch readback is bounded to eight local checks after the first snapshot.
// No native requests or writes occur while waiting for the launched pane.
async function observeStartup(
  launched: Session,
  observe: () => Session | undefined,
  wait: Sleep = delay,
): Promise<Session | undefined> {
  let observed = observe();
  for (
    let checks = 0;
    checks < 8 &&
    observed &&
    observed.state !== "live" &&
    (observed.state !== "dead" || observed.shell) &&
    (!observed.pane || observed.pane === launched.pane);
    checks++
  ) {
    // eslint-disable-next-line no-await-in-loop
    await wait(250);
    observed = observe();
  }
  return observed;
}

/** The MCP server name of the wake channel in each Claude frontend. */
export const CHANNEL_SERVER = "coordination-kit";

/**
 * The launch configuration of a Claude frontend's wake channel, which runs
 * `coordination-kit wake channel`. The channel takes its role from the Claude
 * session that starts it. Codex sessions have none.
 */
export function roleChannel<S extends Pick<Session, "harness" | "id">>(
  { root, stateDir }: Pick<Layout, "root" | "stateDir">,
  write: boolean,
  session: S,
): S & Pick<Session, "channelConfig" | "channelServer"> {
  if (session.harness !== "claude") {
    return session;
  }
  const server = CHANNEL_SERVER;
  const messaging = installedMessaging(root);
  if (messaging.cli === undefined) {
    throw new Error(messaging.reason);
  }
  const frontendsDir = resolve(stateDir, "session-frontends");
  const path = resolve(frontendsDir, `${session.id}.mcp.json`);
  const content = `${JSON.stringify(
    {
      mcpServers: {
        [server]: {
          command: process.execPath,
          args: [messaging.cli, "--root", root, "wake", "channel"],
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
      stat.uid !== process.getuid?.() ||
      readFileSync(path, "utf8") !== content
    ) {
      throw new Error("Claude role channel configuration is not an exact owned match");
    }
  } else if (write) {
    mkdirSync(frontendsDir, { recursive: true });
    writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  }
  return { ...session, channelConfig: path, channelServer: server };
}

export function markPane(
  session: Session,
  handoffMarker?: string | null,
  tmux: Tmux = runTmux,
): void {
  for (const [key, value] of Object.entries({
    "session-role": session.role,
    "session-harness": session.harness,
    "agent-thread-id": session.id,
    "session-marker": session.marker,
    ...(handoffMarker ? { "session-handoff-marker": handoffMarker } : {}),
  })) {
    tmux(["set-option", "-p", "-t", String(session.pane), `@${key}`, String(value)]);
  }
}

interface WindowGroup {
  id: string;
  index: number;
  name: string;
  known: boolean;
}

export function sortWindows(
  roleList: RoleList,
  session: Session,
  tmux: Tmux = runTmux,
  settings?: SessionSettings,
): void {
  const rows = tmux([
    "list-panes",
    "-s",
    "-t",
    String(session.tmuxSession),
    "-F",
    "#{window_id}\t#{window_index}\t#{window_name}\t#{@session-role}\t#{@session-harness}",
  ]);
  const groups = new Map<string, WindowGroup>();
  for (const line of rows.split("\n").filter(Boolean)) {
    const [id = "", index, name = "", role = "", harness] = line.split("\t");
    const known =
      Object.hasOwn(roleList.roles, role) &&
      windowName(roleEntry(roleList, role), settings) === name &&
      harness === session.harness;
    const item = groups.get(id) ?? { id, index: Number(index), name, known: true };
    item.known &&= known;
    groups.set(id, item);
  }
  const current = [...groups.values()].filter((w) => w.known).sort((a, b) => a.index - b.index);
  if (new Set(current.map((w) => w.name)).size !== current.length) {
    return;
  }
  const desired = [...current].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 0; i < current.length; i++) {
    const want = desired[i] as WindowGroup;
    const here = current[i] as WindowGroup;
    const other = current.findIndex((w) => w.id === want.id);
    if (i !== other) {
      tmux(["swap-window", "-s", want.id, "-t", here.id]);
      [current[i], current[other]] = [current[other] as WindowGroup, here];
    }
  }
}

export function launchSession(
  session: Session,
  socket: string | null,
  handoffMarker?: string | null,
  tmux: Tmux = runTmux,
): Session {
  if (session.state === "live") {
    if (session.missingMarkers) {
      markPane(session, handoffMarker, tmux);
    }
    return {
      ...session,
      action: session.missingMarkers ? "markers-repaired" : "preserved",
    };
  }
  if (session.state !== "missing" && session.state !== "dead") {
    throw new Error(`${session.role}: ${session.reason}`);
  }
  // Quote every token, including the working directory and exact native ID.
  const launch = ["env", `CODEX_CONTROL_SOCKET=${socket}`, ...launchArgs(session, socket)]
    .map(quote)
    .join(" ");
  // Preserve early trust/authentication exits for inspection without answering dialogs.
  const command = `tmux set-option -p -t "$TMUX_PANE" remain-on-exit on && exec ${launch}`;
  let pane = String(session.pane);
  if (session.state === "dead") {
    // -k replaces only an idle shell left in an exact session.
    tmux([
      "respawn-pane",
      ...(session.shell ? ["-k"] : []),
      "-t",
      pane,
      "-c",
      session.cwd,
      command,
    ]);
  } else {
    let tmuxSessions: string[];
    try {
      tmuxSessions = tmux(["list-sessions", "-F", "#{session_name}"]).split("\n");
    } catch (error) {
      if (!missingTmuxServer(error)) {
        throw error;
      }
      tmuxSessions = [];
    }
    const tmuxSession = String(session.tmuxSession);
    const existing = tmuxSessions.includes(tmuxSession);
    pane = tmux([
      existing ? "new-window" : "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      ...(existing ? ["-t", `${tmuxSession}:`] : ["-s", tmuxSession]),
      "-n",
      String(session.name),
      "-c",
      session.cwd,
      command,
    ]);
  }
  markPane({ ...session, pane }, handoffMarker, tmux);
  tmux(["set-option", "-w", "-t", pane, "automatic-rename", "off"]);
  tmux(["set-option", "-w", "-t", pane, "allow-rename", "off"]);
  return { ...session, pane, action: "launch-requested" };
}

/**
 * Run `status` or `brief`. Both print one JSON report and exit 0, except that `brief --send`
 * exits 1 when it did not send a requested brief.
 */
export async function main(
  ports: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const output = ports.output ?? console.log;
  if (!argv.length || ["--help", "-h"].includes(argv[0] ?? "")) {
    output(helpText());
    return EXIT_OK;
  }
  const request = parseCommand(argv);
  if (request.help) {
    output(helpText(request.command));
    return EXIT_OK;
  }
  if (!["status", "brief"].includes(request.command)) {
    throw new Error(`Run workspace-kit ${request.command} through its own entry point`);
  }
  const sessions = await runSessions(ports, request);
  const unsent = sessions.some((session) => session.orientation?.state === "not-sent");
  return request.command === "brief" && request.send && unsent ? EXIT_PROBLEMS : EXIT_OK;
}

/**
 * Run status, brief or the internal launch step of start for a parsed request, print the report
 * and return its sessions. Start passes the role list revision it planned with as expectedRevision.
 */
export async function runSessions(
  ports: Ports,
  request: Request,
  expectedRevision?: number,
): Promise<Session[]> {
  const { addresses, command } = request;
  if (!addresses.length && command !== "status") {
    throw new Error("Select at least one ADDRESS");
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  const workspaceSettings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const socketPath = roleList.codexControlSocket;
  const catalog = loadCatalog(root);
  const settings = workspaceSettings.sessions;
  const roles = addresses.length
    ? resolveAddresses(roleList, addresses)
    : Object.keys(roleList.roles).sort();
  // A held handoff target with no Claude conversation on the target harness gets a
  // fresh ID; Coordination Kit registers it when that session runs join.
  const create = command === "launch" && request.newConversation && request.noBrief;
  const fresh: Record<string, string> = {};
  for (const role of create ? roles : []) {
    const entry = roleEntry(roleList, role);
    const harness = request.harness ?? entry.harness;
    if (harness === "claude" && entry.conversations.claude === null) {
      fresh[role] = randomUUID();
    }
  }
  const options = {
    roles,
    create,
    fresh,
    // Coordination Kit's role check reports unbound roles; status lists them.
    includeUnbound: command === "status",
    harness: request.harness,
    // status only observes, so it may plan another harness than the registered one.
    held: request.noBrief || command === "status",
    settings,
  };
  if (expectedRevision !== undefined && roleList.revision !== expectedRevision) {
    throw new Error("Registry changed; re-plan");
  }
  const exactRoleList = () => {
    const current = readRoleList(ports, root);
    return current.revision === roleList.revision ? current : null;
  };
  const snapshot = () => {
    const all = (ports.processes ?? (() => processes("/proc", socketPath)))();
    const panes = (ports.panes ?? inspectPanes)(all);
    const current = exactRoleList();
    return current ? plan(current, options, panes, all) : null;
  };
  const observeSession = (role: string) => snapshot()?.find((session) => session.role === role);
  const currentCatalog = () => catalogHash(loadCatalog(root)) === catalogHash(catalog);
  const planned = snapshot();
  if (!planned) {
    throw new Error("Registry changed; re-plan");
  }
  let sessions: Session[] = planned;
  if (request.newConversation && sessions.some((session) => session.harness !== "claude")) {
    throw new Error("--new creates only Claude conversations");
  }
  const probes = new Map<string, ToolResult>();
  const probe = (binary: string, args: string[]) => {
    const key = JSON.stringify([binary, args]);
    const known = probes.get(key);
    if (known) {
      return known;
    }
    const result = probeBinary(binary, args);
    probes.set(key, result);
    return result;
  };
  const toolReports = new Map<string, ToolSummary>(
    sessions.map((session) => [
      session.role,
      (ports.tools ?? roleTools)(root, session, roleContract(catalog, session.role), { probe }),
    ]),
  );
  if (command === "status") {
    sessions = sessions.map((session) => ({ ...session, tools: toolReports.get(session.role) }));
  }
  if (command === "brief") {
    sessions = sessions.map((session) => ({
      ...session,
      tools: toolReports.get(session.role),
      brief: session.id
        ? startupBrief(
            layout,
            roleList,
            catalog,
            session,
            toolReports.get(session.role),
            options.held,
            true,
            settings,
          )
        : null,
    }));
  }
  const problems = sessions
    .filter((s) => s.state === "blocked")
    .map((s) => `${s.role}: ${s.reason}`);
  for (const session of sessions) {
    problems.push(...(toolReports.get(session.role)?.launchIssues ?? []));
  }
  for (const session of sessions) {
    if (
      session.state === "live" &&
      !session.remoteRequested &&
      (session.harness === "codex" || settings.remoteControl)
    ) {
      problems.push(
        `${session.role}: live frontend lacks matching remote configuration; preserved`,
      );
    }
  }
  for (const session of sessions) {
    if (!existsSync(session.cwd) || !existsSync(session.worktree)) {
      problems.push(`${session.role}: registered root or worktree missing`);
    }
  }
  for (const session of sessions.filter((s) => s.id && s.state !== "live")) {
    try {
      roleChannel(layout, false, session);
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }
  if (command === "brief" && request.send) {
    for (const [index, session] of sessions.entries()) {
      const brief = session.brief as Brief;
      const block = roleCheckBlock(ports, root, session.role);
      if (block) {
        sessions[index] = {
          ...session,
          state: "blocked",
          ...block,
          orientation: {
            id: orientationId(session, brief),
            state: "not-sent",
            reason: block.reason,
          },
        };
        continue;
      }
      const fresh = observeSession(session.role);
      const eligible =
        !options.held &&
        problems.length === 0 &&
        fresh?.state === "live" &&
        fresh.remoteRequested &&
        fresh.harness === fresh.effectiveHarness &&
        fresh.id === session.id &&
        currentCatalog();
      sessions[index] = {
        ...session,
        observedState: fresh?.state ?? "unverified",
        orientation:
          eligible && fresh
            ? queueOrientation(ports, root, fresh, brief)
            : {
                id: orientationId(session, brief),
                state: "not-sent",
                reason: options.held
                  ? "HOLD preparation is artifact-only"
                  : "Fresh exact live effective owner, matching remote configuration " +
                    "and unchanged registry/catalog required",
              },
      };
    }
  }
  if (command === "launch") {
    if (problems.length) {
      throw new Error(problems.join("; "));
    }
    const lockPath = resolve(layout.stateDir, "session-resume.lock");
    const tmux = ports.tmux ?? runTmux;
    await resumeLock(lockPath, async () => {
      for (const [index, session] of sessions.entries()) {
        let fresh = observeSession(session.role);
        if (!fresh) {
          throw new Error("Registry changed; re-plan");
        }
        if (!currentCatalog()) {
          throw new Error("Role catalog changed; re-plan");
        }
        const brief = startupBrief(
          layout,
          roleList,
          catalog,
          fresh,
          toolReports.get(session.role),
          options.held,
          true,
          settings,
        );
        if (fresh.state !== "live") {
          fresh = roleChannel(layout, true, fresh);
        }
        const result = launchSession(
          request.newConversation ? { ...fresh, create: true } : fresh,
          socketPath,
          request.handoffMarker,
          tmux,
        );
        if (fresh.state === "missing") {
          sortWindows(roleList, fresh, tmux, settings);
        }
        const observe = () => {
          const observed = observeSession(session.role);
          return currentCatalog() ? observed : undefined;
        };
        const started = result.action === "launch-requested" && !options.held;
        const observed = started
          ? // eslint-disable-next-line no-await-in-loop
            await observeStartup(result, observe, ports.startupWait)
          : observe();
        const orientation =
          started &&
          observed?.state === "live" &&
          observed.pane === result.pane &&
          observed.id === fresh.id &&
          observed.harness === fresh.harness &&
          observed.harness === observed.effectiveHarness &&
          observed.remoteRequested &&
          exactRoleList() &&
          currentCatalog()
            ? queueOrientation(ports, root, observed, brief)
            : {
                id: orientationId(fresh, brief),
                state: "not-sent",
                reason: options.held
                  ? "HOLD preparation is artifact-only"
                  : started
                    ? "Fresh frontend or unchanged binding could not be verified"
                    : "Existing owner preserved",
                ...(started
                  ? {
                      nextAction:
                        "Verify the exact live binding, then run " +
                        `./node_modules/.bin/workspace-kit brief --send ${session.role} ` +
                        "from the workspace root",
                    }
                  : {}),
              };
        sessions[index] = {
          ...result,
          tools: toolReports.get(session.role),
          brief,
          orientation,
          observedState: observed?.state ?? "unverified",
        };
      }
    });
  }
  // Status adds Coordination Kit's identity checks, the wake pause and the
  // Delivery Kit runner to the process and pane facts above.
  let status = {};
  if (command === "status") {
    let identity: RoleCheckResult | null = null;
    try {
      identity = roleCheck(ports, root, options.roles);
      if (!identity.passed) {
        problems.push(
          `coordination-kit role check reported failing roles: ${failingRoles(identity.report).join(", ")}`,
        );
      }
    } catch (error) {
      problems.push(errorMessage(error));
    }
    let paused: boolean | null = null;
    try {
      paused = ports.wakePaused ? ports.wakePaused() : wakeControl(ports, root).paused();
    } catch (error) {
      problems.push(errorMessage(error));
    }
    const delivery = deliveryDiagnostics(ports, root);
    if (delivery.runner.status === "unavailable") {
      problems.push(`delivery-kit status unavailable: ${String(delivery.runner.reason)}`);
    }
    status = {
      roleCheck: identity,
      wakes: { paused },
      delivery: { managed: workspaceSettings.deliveryManaged, ...delivery },
    };
  }
  (ports.output ?? console.log)(
    JSON.stringify(
      {
        schema: 1,
        revision: roleList.revision,
        verification,
        codexControlSocket: socketPath,
        ...status,
        sessions,
        problems,
      },
      null,
      2,
    ),
  );
  return sessions;
}
