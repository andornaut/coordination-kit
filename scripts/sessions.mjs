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
  roleCheck,
  workspaceLayout,
} from "./coordination-cli.mjs";
import {
  deliveryCheck,
  deliveryDiagnostics,
  deliveryLanes,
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

export function markPane(slot, handoffMarker, tmux = runTmux) {
  for (const [key, value] of Object.entries({
    "session-role": slot.role,
    "session-harness": slot.harness,
    "agent-thread-id": slot.id,
    "session-marker": slot.marker,
    ...(handoffMarker ? { "session-handoff-marker": handoffMarker } : {}),
  })) {
    tmux(["set-option", "-p", "-t", slot.pane, `@${key}`, value]);
  }
}

export function sortWindows(roleList, slot, tmux = runTmux, settings) {
  const rows = tmux([
    "list-panes",
    "-s",
    "-t",
    slot.session,
    "-F",
    "#{window_id}\t#{window_index}\t#{window_name}\t#{@session-role}\t#{@session-harness}",
  ]);
  const groups = new Map();
  for (const line of rows.split("\n").filter(Boolean)) {
    const [id, index, name, role, harness] = line.split("\t");
    const known =
      Object.hasOwn(roleList.roles, role ?? "") &&
      windowName(roleList.roles[role], settings) === name &&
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

export function resumeSlot(slot, socket, handoffMarker, tmux = runTmux) {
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
      if (!missingTmuxServer(error)) throw error;
      sessions = [];
    }
    const existing = sessions.includes(slot.session);
    pane = tmux([
      existing ? "new-window" : "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      ...(existing ? ["-t", `${slot.session}:`] : ["-s", slot.session]),
      "-n",
      slot.name,
      "-c",
      slot.cwd,
      command,
    ]);
  }
  markPane({ ...slot, pane }, handoffMarker, tmux);
  tmux(["set-option", "-w", "-t", pane, "automatic-rename", "off"]);
  tmux(["set-option", "-w", "-t", pane, "allow-rename", "off"]);
  return { ...slot, pane, action: "resume-requested" };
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
  const { sessions: settings, deliveryStartup = {} } = (
    ports.readWorkspaceSettings ?? readWorkspaceSettings
  )(root);
  const options = {
    roles: addresses.length ? addresses : Object.keys(roleList.roles),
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
  const observeSlot = (role) => snapshot()?.find((slot) => slot.role === role);
  const currentCatalog = () =>
    catalogHash(loadCatalog(root)) === catalogHash(catalog);
  let slots = snapshot();
  if (!slots) throw new Error("Registry changed; re-plan");
  if (
    request.newConversation &&
    slots.some((slot) => slot.harness !== "claude")
  )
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
      (ports.tools ?? roleTools)(root, slot, roleContract(catalog, slot.role), {
        probe,
      }),
    ]),
  );
  if (command !== "launch")
    slots = slots.map((slot) => ({
      ...slot,
      tools: toolReports.get(slot.role),
      brief: slot.id
        ? startupBrief(
            layout,
            roleList,
            catalog,
            slot,
            toolReports.get(slot.role),
            options.held,
            command === "brief",
            settings,
          )
        : null,
    }));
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
    try {
      roleChannel(layout, false, slot, settings.claudeChannel);
    } catch (error) {
      issues.push(error.message);
    }
  }
  if (command === "brief" && request.dispatch) {
    for (const [index, slot] of slots.entries()) {
      const fresh = observeSlot(slot.role);
      const eligible =
        !options.held &&
        issues.length === 0 &&
        fresh?.state === "live" &&
        fresh.remoteRequested &&
        fresh.harness === fresh.effectiveHarness &&
        fresh.id === slot.id &&
        currentCatalog();
      slots[index] = {
        ...slot,
        observedState: fresh?.state ?? "unverified",
        orientation: eligible
          ? queueOrientation(root, fresh, slot.brief, ports.message)
          : {
              id: orientationId(slot, slot.brief),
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
      for (const [index, slot] of slots.entries()) {
        let fresh = observeSlot(slot.role);
        if (!fresh) throw new Error("Registry changed; re-plan");
        if (!currentCatalog()) throw new Error("Role catalog changed; re-plan");
        const brief = startupBrief(
          layout,
          roleList,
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
          request.newConversation ? { ...fresh, create: true } : fresh,
          socketPath,
          request.handoffMarker,
          ports.tmux ?? runTmux,
        );
        if (fresh.state === "missing")
          sortWindows(roleList, fresh, ports.tmux ?? runTmux, settings);
        const observe = () => {
          const observed = observeSlot(slot.role);
          return currentCatalog() ? observed : undefined;
        };
        const started = result.action === "resume-requested" && !options.held;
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
                      nextAction: `Verify the exact live binding, then run ./node_modules/.bin/workspace-kit brief --dispatch ${slot.role} from the workspace root`,
                    }
                  : {}),
              };
        slots[index] = {
          ...result,
          tools: toolReports.get(slot.role),
          brief,
          orientation,
          observedState: observed?.state ?? "unverified",
        };
      }
    });
  }
  // Check adds Coordination Kit's identity checks and Delivery Kit's
  // configuration check to the process, pane and version facts above.
  let lanes = [];
  let identity = null;
  let configuration = null;
  if (command === "check") {
    try {
      identity = roleCheck(ports, root, addresses);
      if (!identity.passed)
        issues.push("coordination-kit role check reported failing roles");
    } catch (error) {
      issues.push(error.message);
    }
    try {
      lanes = deliveryLanes(ports, root);
    } catch (error) {
      issues.push(error.message);
    }
    configuration = deliveryCheck(ports, root);
    if (configuration?.status === "failed")
      issues.push(`delivery-kit check failed: ${configuration.reason}`);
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
              kits: kitVersions(root),
              delivery: {
                check: configuration,
                ...deliveryDiagnostics(
                  root,
                  lanes,
                  deliveryStartup,
                  addresses.length
                    ? appsForRoles(
                        roleList,
                        slots.map((slot) => slot.role),
                      )
                    : undefined,
                  ports,
                ),
              },
            }
          : {}),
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
