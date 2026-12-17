#!/usr/bin/env node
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
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  appsForRoles,
  controlSocket,
  readRoleList,
  resolveAddresses,
  roleCheck,
  roleCheckBlock,
  workspaceLayout,
} from "./coordination-cli.mjs";
import {
  deliveryApps,
  deliveryCheck,
  deliveryDiagnostics,
} from "./delivery-runner.mjs";
import { helpText, parseCommand } from "./command-line.mjs";
import { assertOrdinaryWorkspace } from "./retired-admission.mjs";
import { catalogHash, loadCatalog, roleContract } from "./role-catalog.mjs";
import {
  installedMessaging,
  kitVersions,
  probeBinary,
  roleTools,
} from "./role-tools.mjs";
import {
  launchArgs,
  plan,
  quote,
  windowName,
  verification,
} from "./session-plan.mjs";
import {
  inspectPanes,
  missingTmuxServer,
  processes,
  runTmux,
} from "./session-observation.mjs";
import {
  orientationId,
  queueOrientation,
  startupBrief,
} from "./session-brief.mjs";
import { readWorkspaceSettings } from "./workspace-settings.mjs";

export {
  checkpointFor,
  orientationId,
  queueOrientation,
  startupBrief,
} from "./session-brief.mjs";

export {
  controlSocket,
  readRoleList,
  workspaceLayout,
} from "./coordination-cli.mjs";

export { inspectPanes, processes };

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

export function roleChannel({ root, varDir }, write, session, server) {
  if (session.harness !== "claude" || server === undefined) return session;
  const messaging = installedMessaging(root);
  if (messaging.status !== "available") throw new Error(messaging.reason);
  const frontendsDir = resolve(varDir, "session-frontends");
  const path = resolve(frontendsDir, `${session.id}.mcp.json`);
  const content = `${JSON.stringify(
    {
      mcpServers: {
        [server]: {
          command: process.execPath,
          args: [
            messaging.cli,
            "--root",
            root,
            "wake",
            "channel",
            "--conversation",
            session.id,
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
  return { ...session, channelConfig: path, channelServer: server };
}

export function markPane(session, handoffMarker, tmux = runTmux) {
  for (const [key, value] of Object.entries({
    "session-role": session.role,
    "session-harness": session.harness,
    "agent-thread-id": session.id,
    "session-marker": session.marker,
    ...(handoffMarker ? { "session-handoff-marker": handoffMarker } : {}),
  })) {
    tmux(["set-option", "-p", "-t", session.pane, `@${key}`, value]);
  }
}

export function sortWindows(roleList, session, tmux = runTmux, settings) {
  const rows = tmux([
    "list-panes",
    "-s",
    "-t",
    session.tmuxSession,
    "-F",
    "#{window_id}\t#{window_index}\t#{window_name}\t#{@session-role}\t#{@session-harness}",
  ]);
  const groups = new Map();
  for (const line of rows.split("\n").filter(Boolean)) {
    const [id, index, name, role, harness] = line.split("\t");
    const known =
      Object.hasOwn(roleList.roles, role ?? "") &&
      windowName(roleList.roles[role], settings) === name &&
      harness === session.harness;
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

export function launchSession(session, socket, handoffMarker, tmux = runTmux) {
  if (session.state === "live") {
    if (session.missingMarkers) markPane(session, handoffMarker, tmux);
    return {
      ...session,
      action: session.missingMarkers ? "markers-repaired" : "preserved",
    };
  }
  if (!["missing", "dead"].includes(session.state))
    throw new Error(`${session.role}: ${session.reason}`);
  // Quote every token, including the working directory and exact native ID.
  const launch = [
    "env",
    `CODEX_CONTROL_SOCKET=${socket}`,
    ...launchArgs(session, socket),
  ]
    .map(quote)
    .join(" ");
  // Preserve early trust/authentication exits for inspection without answering dialogs.
  const command = `tmux set-option -p -t "$TMUX_PANE" remain-on-exit on && exec ${launch}`;
  let pane = session.pane;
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
    let tmuxSessions;
    try {
      tmuxSessions = tmux(["list-sessions", "-F", "#{session_name}"]).split(
        "\n",
      );
    } catch (error) {
      if (!missingTmuxServer(error)) throw error;
      tmuxSessions = [];
    }
    const existing = tmuxSessions.includes(session.tmuxSession);
    pane = tmux([
      existing ? "new-window" : "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      ...(existing
        ? ["-t", `${session.tmuxSession}:`]
        : ["-s", session.tmuxSession]),
      "-n",
      session.name,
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
  ports = {},
  argv = process.argv.slice(2),
  retiredOwner,
) {
  if (retiredOwner != null)
    throw new Error("The selected launcher owner interface has been retired");
  const output = ports.output ?? console.log;
  if (!argv.length || ["--help", "-h"].includes(argv[0])) {
    output(helpText());
    return;
  }
  const request = parseCommand(argv);
  if (!["check", "brief"].includes(request.command))
    throw new Error(
      `Run workspace-kit ${request.command} through its own entry point`,
    );
  if (request.help) {
    output(helpText(request.command));
    return;
  }
  return runSessions(ports, request);
}

/**
 * Run check, brief or the internal launch step of start for a parsed request.
 * Start passes the role list revision it planned with as expectedRevision.
 */
export async function runSessions(ports, request, expectedRevision) {
  const { command, addresses } = request;
  if (!addresses.length && command !== "check")
    throw new Error("Select at least one ADDRESS");
  const root = realpathSync(request.root ?? process.cwd());
  assertOrdinaryWorkspace(root);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const socketPath = controlSocket(roleList);
  const catalog = loadCatalog(root);
  const workspaceSettings = (
    ports.readWorkspaceSettings ?? readWorkspaceSettings
  )(root);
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
  if (expectedRevision !== undefined && roleList.revision !== expectedRevision)
    throw new Error("Registry changed; re-plan");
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
  const observeSession = (role) =>
    snapshot()?.find((session) => session.role === role);
  const currentCatalog = () =>
    catalogHash(loadCatalog(root)) === catalogHash(catalog);
  let sessions = snapshot();
  if (!sessions) throw new Error("Registry changed; re-plan");
  if (
    request.newConversation &&
    sessions.some((session) => session.harness !== "claude")
  )
    throw new Error("--new creates only Claude conversations");
  const probes = new Map();
  const probe = (binary, args) => {
    const key = JSON.stringify([binary, args]);
    if (!probes.has(key)) probes.set(key, probeBinary(binary, args));
    return probes.get(key);
  };
  const toolReports = new Map(
    sessions.map((session) => [
      session.role,
      (ports.tools ?? roleTools)(
        root,
        session,
        roleContract(catalog, session.role),
        {
          probe,
        },
      ),
    ]),
  );
  if (command !== "launch")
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
  const issues = sessions
    .filter((s) => s.state === "blocked")
    .map((s) => `${s.role}: ${s.reason}`);
  for (const session of sessions)
    issues.push(...toolReports.get(session.role).launchIssues);
  for (const session of sessions)
    if (
      session.state === "live" &&
      !session.remoteRequested &&
      (session.harness === "codex" || settings.remoteControl)
    )
      issues.push(
        `${session.role}: live frontend lacks matching remote configuration; preserved`,
      );
  for (const session of sessions)
    if (!existsSync(session.cwd) || !existsSync(session.worktree))
      issues.push(`${session.role}: registered root or worktree missing`);
  for (const session of sessions.filter((s) => s.id && s.state !== "live")) {
    try {
      roleChannel(layout, false, session, settings.claudeChannel);
    } catch (error) {
      issues.push(error.message);
    }
  }
  if (command === "brief" && request.send) {
    for (const [index, session] of sessions.entries()) {
      const block = roleCheckBlock(ports, root, session.role);
      if (block) {
        sessions[index] = {
          ...session,
          state: "blocked",
          ...block,
          orientation: {
            id: orientationId(session, session.brief),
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
        orientation: eligible
          ? queueOrientation(root, fresh, session.brief, ports.message)
          : {
              id: orientationId(session, session.brief),
              state: "not-sent",
              reason: options.held
                ? "HOLD preparation is artifact-only"
                : "Fresh exact live effective owner, matching remote configuration and unchanged registry/catalog required",
            },
      };
    }
  }
  if (command === "launch") {
    if (issues.length) throw new Error(issues.join("; "));
    const lockPath = resolve(layout.varDir, "session-resume.lock");
    await resumeLock(lockPath, async () => {
      for (const [index, session] of sessions.entries()) {
        let fresh = observeSession(session.role);
        if (!fresh) throw new Error("Registry changed; re-plan");
        if (!currentCatalog()) throw new Error("Role catalog changed; re-plan");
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
        if (fresh.state !== "live")
          fresh = roleChannel(layout, true, fresh, settings.claudeChannel);
        const result = launchSession(
          request.newConversation ? { ...fresh, create: true } : fresh,
          socketPath,
          request.handoffMarker,
          ports.tmux ?? runTmux,
        );
        if (fresh.state === "missing")
          sortWindows(roleList, fresh, ports.tmux ?? runTmux, settings);
        const observe = () => {
          const observed = observeSession(session.role);
          return currentCatalog() ? observed : undefined;
        };
        const started = result.action === "launch-requested" && !options.held;
        const observed = started
          ? await observeStartup(result, observe, ports.startupWait)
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
                      nextAction: `Verify the exact live binding, then run ./node_modules/.bin/workspace-kit brief --send ${session.role} from the workspace root`,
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
  let targets = [];
  let identity = null;
  let configuration = [];
  const kits = command === "check" ? kitVersions(root) : null;
  if (command === "check") {
    if (kits.installed.deliveryKit === null)
      issues.push(
        `Workspace Delivery Kit missing (peer range ${kits.peerRanges.deliveryKit})`,
      );
    try {
      identity = roleCheck(ports, root, options.roles);
      if (!identity.passed)
        issues.push("coordination-kit role check reported failing roles");
    } catch (error) {
      issues.push(error.message);
    }
    try {
      targets = deliveryApps(roleList, workspaceSettings);
    } catch (error) {
      issues.push(error.message);
    }
    configuration = deliveryCheck(ports, root, targets);
    for (const result of configuration)
      if (result.ok !== true)
        issues.push(
          result.error
            ? `delivery-kit check failed for ${result.app}: ${result.error}`
            : `delivery-kit check failed for ${result.appId}`,
        );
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
                check: configuration,
                ...deliveryDiagnostics(
                  ports,
                  root,
                  targets,
                  addresses.length
                    ? appsForRoles(
                        roleList,
                        sessions.map((session) => session.role),
                      )
                    : undefined,
                ),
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
