import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { helpText, parseCommand } from "./command-line.ts";
import {
  controlSocket,
  errorMessage,
  readRoleList,
  resolveAddresses,
  roleCheck,
  roleCheckBlock,
  roleEntry,
  workspaceLayout,
} from "./coordination-cli.ts";
import { assertNotifyAddresses, deliveryCheck, deliveryDiagnostics } from "./delivery-runner.ts";
import { assertOrdinaryWorkspace } from "./retired-admission.ts";
import { catalogHash, loadCatalog, roleContract } from "./role-catalog.ts";
import { installedMessaging, kitVersions, probeBinary, roleTools } from "./role-tools.ts";
import { orientationId, queueOrientation, startupBrief } from "./session-brief.ts";
import { inspectPanes, missingTmuxServer, processes, runTmux } from "./session-observation.ts";
import { launchArgs, plan, quote, verification, windowName } from "./session-plan.ts";
import type {
  Brief,
  Json,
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
import { readWorkspaceSettings } from "./workspace-settings.ts";

export async function resumeLock<T>(path: string, action: () => T | Promise<T>): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    // flock's duplicated descriptor shares this open-file description until close/exit.
    try {
      execFileSync("flock", ["--nonblock", "3"], {
        stdio: ["ignore", "pipe", "pipe", fd],
      });
    } catch {
      throw new Error("Resume lock unavailable: another helper is active, or flock is unavailable");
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

export function roleChannel<S extends Pick<Session, "harness" | "id">>(
  { root, stateDir }: Pick<Layout, "root" | "stateDir">,
  write: boolean,
  session: S,
  server?: string,
): S & Pick<Session, "channelConfig" | "channelServer"> {
  if (session.harness !== "claude" || server === undefined) {
    return session;
  }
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
          args: [messaging.cli, "--root", root, "wake", "channel", "--conversation", session.id],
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

export async function main(
  ports: Ports = {},
  argv: string[] = process.argv.slice(2),
  retiredOwner?: unknown,
): Promise<void> {
  if (retiredOwner != null) {
    throw new Error("The selected launcher owner interface has been retired");
  }
  const output = ports.output ?? console.log;
  if (!argv.length || ["--help", "-h"].includes(argv[0] ?? "")) {
    output(helpText());
    return;
  }
  const request = parseCommand(argv);
  if (!["check", "brief"].includes(request.command)) {
    throw new Error(`Run workspace-kit ${request.command} through its own entry point`);
  }
  if (request.help) {
    output(helpText(request.command));
    return;
  }
  await runSessions(ports, request);
}

/**
 * Run check, brief or the internal launch step of start for a parsed request.
 * Start passes the role list revision it planned with as expectedRevision.
 */
export async function runSessions(
  ports: Ports,
  request: Request,
  expectedRevision?: number,
): Promise<void> {
  const { addresses, command } = request;
  if (!addresses.length && command !== "check") {
    throw new Error("Select at least one ADDRESS");
  }
  const root = realpathSync(request.root ?? process.cwd());
  assertOrdinaryWorkspace(root);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const socketPath = controlSocket(roleList);
  const catalog = loadCatalog(root);
  const workspaceSettings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
  const settings = workspaceSettings.sessions;
  const options = {
    roles: addresses.length
      ? resolveAddresses(roleList, addresses)
      : Object.keys(roleList.roles).sort(),
    // Coordination Kit's role check reports unbound roles; check lists them.
    includeUnbound: command === "check",
    harness: request.harness,
    held: request.noBrief,
    settings,
  };
  if (expectedRevision !== undefined && roleList.revision !== expectedRevision) {
    throw new Error("Registry changed; re-plan");
  }
  const exactRoleList = () => {
    assertOrdinaryWorkspace(root);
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
  if (command !== "launch") {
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
            command === "brief",
            settings,
          )
        : null,
    }));
  }
  const issues = sessions.filter((s) => s.state === "blocked").map((s) => `${s.role}: ${s.reason}`);
  for (const session of sessions) {
    issues.push(...(toolReports.get(session.role)?.launchIssues ?? []));
  }
  for (const session of sessions) {
    if (
      session.state === "live" &&
      !session.remoteRequested &&
      (session.harness === "codex" || settings.remoteControl)
    ) {
      issues.push(`${session.role}: live frontend lacks matching remote configuration; preserved`);
    }
  }
  for (const session of sessions) {
    if (!existsSync(session.cwd) || !existsSync(session.worktree)) {
      issues.push(`${session.role}: registered root or worktree missing`);
    }
  }
  for (const session of sessions.filter((s) => s.id && s.state !== "live")) {
    try {
      roleChannel(layout, false, session, settings.claudeChannel);
    } catch (error) {
      issues.push(errorMessage(error));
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
        issues.length === 0 &&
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
            ? queueOrientation(root, fresh, brief, ports.message)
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
    if (issues.length) {
      throw new Error(issues.join("; "));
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
          fresh = roleChannel(layout, true, fresh, settings.claudeChannel);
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
            ? queueOrientation(root, observed, brief, ports.message)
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
  // Check adds Coordination Kit's identity checks and Delivery Kit's
  // configuration check to the process, pane and version facts above.
  let identity: RoleCheckResult | null = null;
  let configuration: Json | null = null;
  const kits = command === "check" ? kitVersions(root) : null;
  if (kits) {
    if (kits.installed.deliveryKit === null) {
      issues.push(`Workspace Delivery Kit missing (peer range ${kits.peerRanges.deliveryKit})`);
    }
    try {
      identity = roleCheck(ports, root, options.roles);
      if (!identity.passed) {
        issues.push("coordination-kit role check reported failing roles");
      }
    } catch (error) {
      issues.push(errorMessage(error));
    }
    try {
      assertNotifyAddresses(roleList, workspaceSettings.deliveryNotify);
    } catch (error) {
      issues.push(errorMessage(error));
    }
    configuration = deliveryCheck(ports, root);
    if (configuration.error) {
      issues.push(`delivery-kit check failed: ${configuration.error}`);
    } else if (!configuration.ok) {
      issues.push("delivery-kit check reported problems");
    }
  }
  (ports.output ?? console.log)(
    JSON.stringify(
      {
        revision: roleList.revision,
        verification,
        codexControlSocket: socketPath,
        ...(command === "check"
          ? {
              roleCheck: identity,
              kits,
              delivery: {
                startup: workspaceSettings.deliveryStartup,
                check: configuration,
                ...deliveryDiagnostics(ports, root),
              },
            }
          : {}),
        sessions,
        issues,
      },
      null,
      2,
    ),
  );
  if (command === "check" && issues.length) {
    // check reports listed issues through the exit code once its report is printed.
    // eslint-disable-next-line require-atomic-updates
    process.exitCode = 1;
  }
}
