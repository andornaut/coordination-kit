import { createHash } from "node:crypto";
import { resolve } from "node:path";
import * as registryApi from "@andornaut/coordination-kit/build/registry";

const { appRoleKeys, resolveHarness, UnknownRole } = registryApi;
const storedRole = Symbol("stored role");

export const verification =
  "Native project, pending questions, quota, HOLD and Remote Control connection require supported native verification by the caller.";

function tmuxName(value, label) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value))
    throw new Error(
      `Invalid ${label}: use letters, digits, hyphens or underscores`,
    );
  return value;
}

export function sessionNamespace(settings) {
  return tmuxName(settings?.namespace ?? "workspace", "workspace namespace");
}

export function sessionPublicRole(registry, role) {
  return (
    registryApi.publicRoleName?.(registry, role) ??
    registry.roles[role]?.publicName ??
    role
  );
}

export function sessionStoredRole(slot) {
  return slot[storedRole] ?? slot.role;
}

export function resolveSessionRole(registry, name, settings) {
  try {
    if (registryApi.resolvePublicRole)
      return registryApi.resolvePublicRole(registry, name);
    const key = Object.keys(registry.roles).find(
      (role) => sessionPublicRole(registry, role) === name,
    );
    if (key !== undefined) return key;
  } catch (error) {
    if (!(error instanceof UnknownRole)) throw error;
  }
  const aliases = settings?.roleAliases ?? {};
  const target = aliases[name];
  if (
    !Object.hasOwn(registry.roles, name) &&
    Object.hasOwn(aliases, name) &&
    Object.hasOwn(registry.roles, target) &&
    sessionPublicRole(registry, target) === target
  )
    return target;
  throw new UnknownRole(name);
}

/** Membership comes from the configuration's exact registry keys. */
export function appForRole(config, role) {
  const memberships = Object.keys(config.apps ?? config.games ?? {}).filter(
    (app) => appRoleKeys(config, app).includes(role),
  );
  if (memberships.length > 1)
    throw new Error(
      `${role}: launch root is ambiguous across apps ${memberships.sort().join(", ")}`,
    );
  return memberships[0] ?? null;
}

export function windowName(config, role, settings, publicRole = role) {
  const windows = settings?.windows ?? {};
  const key = Object.hasOwn(windows, publicRole) ? publicRole : role;
  if (Object.hasOwn(windows, key))
    return tmuxName(windows[key], `window name for ${publicRole}`);
  const app = appForRole(config, role);
  const roleToken = publicRole.replaceAll("/", "_");
  return tmuxName(
    app === null ? `role_${roleToken}` : `app_${app}_${roleToken}`,
    `window name for ${publicRole}`,
  );
}

export function marker(revision, role, harness, id) {
  return `sessions-r${revision}-${createHash("sha256")
    .update(JSON.stringify([role, harness, id]))
    .digest("hex")
    .slice(0, 20)}`;
}

export function quote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

// Both harnesses start in the native root without --add-dir: a role worktree in another repository
// raises a Claude directory-trust prompt, and Codex resume rejects the flag.
export function launchArgs(slot, socket) {
  if (slot.harness === "codex")
    return [
      "codex",
      "resume",
      "--remote",
      `unix://${socket}`,
      "-C",
      slot.cwd,
      slot.id,
    ];
  if (slot.harness !== "claude") throw new Error("Invalid harness");

  const name = slot.name ?? slot.role;
  const args = [
    "claude",
    slot.create ? "--session-id" : "--resume",
    slot.id,
    "--name",
    name,
  ];
  if (slot.remoteControl)
    args.push("--remote-control", slot.remoteControlTitle ?? name);
  if (slot.claudeModel !== undefined) {
    if (
      typeof slot.claudeModel !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(slot.claudeModel)
    )
      throw new Error("Invalid Claude model");
    args.push("--model", slot.claudeModel);
  }
  if (slot.channelConfig || slot.channelServer) {
    if (!slot.channelConfig || !slot.channelServer)
      throw new Error("Claude channel needs a configuration and server name");
    args.push(
      "--mcp-config",
      slot.channelConfig,
      "--dangerously-load-development-channels",
      `server:${tmuxName(slot.channelServer, "Claude channel server name")}`,
    );
  }
  return args;
}

// Only exact resume arguments establish frontend identity; names and markers are hints.
export function identity(socket, argv) {
  const binary = argv[0]?.split("/").at(-1);
  if (binary === "claude") {
    const index =
      argv.indexOf("--resume") >= 0
        ? argv.indexOf("--resume")
        : argv.indexOf("--session-id");
    return index >= 0
      ? {
          harness: "claude",
          id: argv[index + 1],
          remoteRequested: argv.includes("--remote-control"),
        }
      : null;
  }
  if (binary === "codex") {
    let command = 1;
    while (["-c", "--config"].includes(argv[command])) command += 2;
    if (argv[command] !== "resume") return null;
    const ids = argv
      .slice(command + 1)
      .filter((value) =>
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value),
      );
    const index = argv.indexOf("--remote");
    const endpoint =
      index >= 0
        ? argv[index + 1]
        : argv.find((value) => value.startsWith("--remote="))?.slice(9);
    return ids.length === 1
      ? {
          harness: "codex",
          id: ids[0],
          remoteRequested: endpoint === `unix://${socket}`,
        }
      : null;
  }
  return null;
}

export function plan(root, registry, options, panes, processes) {
  if (!options.roles?.length) throw new Error("Select at least one --role");
  if (options.harness && !["codex", "claude"].includes(options.harness))
    throw new Error("Invalid harness");
  const { config, settings } = options;
  const namespace = sessionNamespace(settings);
  const roles = [
    ...new Set(
      options.roles.map((name) => resolveSessionRole(registry, name, settings)),
    ),
  ];
  const targets = new Set();
  const conversations = new Set();
  const aliases = settings?.roleAliases ?? {};
  return roles.sort().map((role) => {
    const publicRole = sessionPublicRole(registry, role);
    const effective = resolveHarness(registry, role);
    const harness = options.harness ?? effective;
    if (harness !== effective && !options.held)
      throw new Error(
        `${publicRole}: --held required for a different target harness`,
      );
    const record = registry.roles[role];
    const id = record.conversations[harness];
    const worktree = resolve(root, record.worktree);
    const appId = appForRole(config, role);
    const app =
      appId === null ? undefined : (config.apps ?? config.games)[appId];
    const cwd = resolve(root, app?.path ?? registry.host.root);
    const session = `${harness}-${namespace}`;
    const name = windowName(config, role, settings, publicRole);
    const titlePrefix = settings?.claudeRemoteControlTitlePrefix;
    const target = `${session}:${name}`;
    if (targets.has(target))
      throw new Error(`Duplicate launch target ${target}`);
    targets.add(target);
    const slot = {
      role: publicRole,
      ...(role !== publicRole ? { [storedRole]: role } : {}),
      appId,
      effectiveHarness: effective,
      harness,
      id: id ?? null,
      cwd,
      worktree,
      session,
      name,
      ...(settings?.claudeModel !== undefined
        ? { claudeModel: settings.claudeModel }
        : {}),
      ...(settings?.remoteControl === true ? { remoteControl: true } : {}),
      ...(harness === "claude" &&
      settings?.remoteControl === true &&
      titlePrefix
        ? { remoteControlTitle: `${titlePrefix}: ${name}` }
        : {}),
    };
    if (!id) {
      const reason = `no registered ${harness} conversation`;
      if (!options.includeUnbound) throw new Error(`${publicRole}: ${reason}`);
      return {
        ...slot,
        state: "blocked",
        reason,
      };
    }
    const conversation = `${harness}:${id}`;
    if (conversations.has(conversation))
      throw new Error(
        `${publicRole}: multiple roles select the same native conversation`,
      );
    conversations.add(conversation);
    const sameConversation = (frontend) =>
      frontend.harness === harness && frontend.id === id;
    const previousMarker = (pane) =>
      pane.role &&
      !Object.hasOwn(registry.roles, pane.role) &&
      Object.hasOwn(aliases, pane.role) &&
      aliases[pane.role] === role &&
      pane.harness === harness &&
      pane.id === id;
    const previous = options.previousSlot;
    const isPreviousPane = (pane) =>
      previous?.state === "live" &&
      previous.role === publicRole &&
      previous.harness === harness &&
      previous.id === id &&
      previous.pane === pane.pane;
    const relevant = panes.filter(
      (p) =>
        p.id === id ||
        isPreviousPane(p) ||
        (p.session === session &&
          ((p.role === role && p.harness === harness) || p.name === name)) ||
        p.frontends.some(sameConversation),
    );
    const owners = processes.filter(sameConversation);
    const verifiedShell = (pane) =>
      (pane.role === role && pane.harness === harness && pane.id === id) ||
      (isPreviousPane(pane) &&
        (!pane.role || pane.role === role || previousMarker(pane)) &&
        (!pane.harness || pane.harness === harness) &&
        (!pane.id || pane.id === id));
    let state = "missing";
    let reason;
    const live = relevant.filter((p) => !p.dead);
    const unreadableOwner = processes.find(
      (p) =>
        p.unreadable &&
        p.harness === harness &&
        (p.id === id ||
          (!p.id &&
            (p.cwd === cwd ||
              live.some((pane) =>
                pane.frontends.some((frontend) => frontend.pid === p.pid),
              )))),
    );
    if (unreadableOwner) {
      state = "blocked";
      reason = `Cannot read ${unreadableOwner.unreadable} for possible owner PID ${unreadableOwner.pid}`;
    } else if (relevant.length > 1 || owners.length > 1) {
      state = "blocked";
      reason = "Multiple candidate panes or frontend processes";
    } else if (
      live.length &&
      live[0].shell &&
      !live[0].frontends.length &&
      owners.length === 0 &&
      verifiedShell(live[0])
    ) {
      // An exact slot whose frontend exited back to its shell is relaunchable.
      state = "dead";
    } else if (live.length) {
      const p = live[0];
      const matchesRoot = (frontend) =>
        sameConversation(frontend) && frontend.cwd === cwd;
      state =
        p.frontends.filter(matchesRoot).length === 1 &&
        p.frontends.every(matchesRoot) &&
        (!p.id || p.id === id) &&
        (!p.role || p.role === role || previousMarker(p)) &&
        (!p.harness || p.harness === harness)
          ? "live"
          : "blocked";
      if (state === "blocked")
        reason = "Live pane identity is ambiguous; preserve it";
    } else if (owners.length) {
      state = "blocked";
      reason = "Frontend exists outside a verified live pane";
    } else if (relevant.length) {
      const p = relevant[0];
      state = verifiedShell(p) ? "dead" : "blocked";
      if (state === "blocked")
        reason = "Dead slot lacks exact role, harness and conversation markers";
    }
    return {
      ...slot,
      state,
      ...(reason ? { reason } : {}),
      ...(state === "live"
        ? {
            remoteRequested: live[0].frontends[0].remoteRequested === true,
            missingMarkers:
              live[0].role !== role || !live[0].harness || !live[0].id,
          }
        : {}),
      ...(relevant[0] ? { pane: relevant[0].pane } : {}),
      ...(state === "dead" && !relevant[0].dead ? { shell: true } : {}),
      marker: marker(registry.revision, role, harness, id),
    };
  });
}
