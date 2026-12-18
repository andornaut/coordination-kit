import { createHash } from "node:crypto";

import { isHarness, resolveAddresses, roleEntry } from "./coordination-cli.ts";
import { coordinationCommand } from "./installed-kits.ts";
import type {
  Harness,
  Pane,
  ProcessInfo,
  RoleEntry,
  RoleList,
  Session,
  SessionSettings,
  SessionState,
} from "./types.ts";

export const verification =
  "Native project, pending questions, quota, HOLD and Remote Control connection " +
  "require supported native verification by the caller.";

/** A tmux session or window name Workspace Kit accepts: no `.` or `:`, which tmux targets use. */
export const TMUX_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
export const TMUX_NAME_RULE = "use letters, digits, hyphens or underscores";

function tmuxName(value: unknown, label: string): string {
  if (typeof value !== "string" || !TMUX_NAME.test(value)) {
    throw new Error(`Invalid ${label}: ${TMUX_NAME_RULE}`);
  }
  return value;
}

export function sessionNamespace(settings: SessionSettings | undefined): string {
  return tmuxName(settings?.tmux?.namespace ?? "workspace", "workspace namespace");
}

/** The app of a named role, or null for a single-role app (kits, the workspace role). */
export function appForRole(entry: RoleEntry): string | null {
  return entry.role === null ? null : entry.app;
}

/**
 * The name of a role's session: its tmux window, its Claude `--name` and its Codex thread name.
 * A role of an app with named roles is `<short>-<role>`, and the role of a single-role app is
 * `<short>`, where `<short>` is the app's short name from `role list`.
 */
export function sessionName(entry: RoleEntry): string {
  return tmuxName(
    entry.role === null ? entry.short : `${entry.short}-${entry.role}`,
    `session name for ${entry.address}`,
  );
}

export function marker(revision: number, role: string, harness: string, id: string): string {
  return `sessions-r${revision}-${createHash("sha256")
    .update(JSON.stringify([role, harness, id]))
    .digest("hex")
    .slice(0, 20)}`;
}

export function quote(value: unknown): string {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

// Both harnesses start in the native root without --add-dir: a role worktree in another repository
// raises a Claude directory-trust prompt, and Codex resume rejects the flag.
export type LaunchTarget = Pick<Session, "cwd" | "harness" | "id" | "role"> & Partial<Session>;

export function launchArgs(session: LaunchTarget, socket: string | null): string[] {
  if (session.harness === "codex") {
    return ["codex", "resume", "--remote", `unix://${socket}`, "-C", session.cwd, session.id ?? ""];
  }
  if (session.harness !== "claude") {
    throw new Error("Invalid harness");
  }

  const name = session.name ?? session.role;
  const args = [
    "claude",
    session.create ? "--session-id" : "--resume",
    session.id ?? "",
    "--name",
    name,
  ];
  if (session.remoteControl) {
    args.push("--remote-control", session.remoteControlTitle ?? name);
  }
  if (session.channelConfig || session.channelServer) {
    if (!session.channelConfig || !session.channelServer) {
      throw new Error("Claude channel needs a configuration and server name");
    }
    args.push(
      "--mcp-config",
      session.channelConfig,
      "--dangerously-load-development-channels",
      `server:${tmuxName(session.channelServer, "Claude channel server name")}`,
    );
  }
  return args;
}

/**
 * Whether a live frontend has the remote configuration its launch would give it: a Codex frontend
 * on the control socket, and a Claude frontend with Remote Control when `claude.remoteControl` is
 * on.
 */
export function remoteMatches(
  settings: SessionSettings | undefined,
  session: Pick<Session, "harness" | "remoteRequested">,
): boolean {
  return (
    session.remoteRequested === true ||
    (session.harness === "claude" && settings?.claude?.remoteControl !== true)
  );
}

export interface FrontendIdentity {
  harness: Harness;
  id: string | undefined;
  remoteRequested: boolean;
}

// Only exact resume arguments establish frontend identity; names and markers are hints.
export function identity(socket: string | null, argv: string[]): FrontendIdentity | null {
  const binary = argv[0]?.split("/").at(-1);
  if (binary === "claude") {
    const index =
      argv.indexOf("--resume") >= 0 ? argv.indexOf("--resume") : argv.indexOf("--session-id");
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
    while (["-c", "--config"].includes(argv[command] ?? "")) {
      command += 2;
    }
    if (argv[command] !== "resume") {
      return null;
    }
    const ids = argv
      .slice(command + 1)
      .filter((value) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value));
    const index = argv.indexOf("--remote");
    const endpoint =
      index >= 0 ? argv[index + 1] : argv.find((value) => value.startsWith("--remote="))?.slice(9);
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

export interface PlanOptions {
  roles?: string[];
  harness?: string | undefined;
  held?: boolean;
  includeUnbound?: boolean;
  /** --held --new: create conversations, with a fresh ID per unregistered role. */
  create?: boolean;
  fresh?: Record<string, string>;
  settings?: SessionSettings | undefined;
  previousSession?: Session | undefined;
}

export function plan(
  roleList: RoleList,
  options: PlanOptions,
  panes: Pane[],
  processes: ProcessInfo[],
): Session[] {
  if (!options.roles?.length) {
    throw new Error("Select at least one ADDRESS");
  }
  if (options.harness && !isHarness(options.harness)) {
    throw new Error("Invalid harness");
  }
  const { settings } = options;
  const namespace = sessionNamespace(settings);
  const roles = resolveAddresses(roleList, options.roles);
  const targets = new Set<string>();
  return roles.map((role): Session => {
    const record = roleEntry(roleList, role);
    const effective = record.harness;
    const harness = (options.harness ?? effective) as Harness;
    if (harness !== effective && !options.held) {
      throw new Error(`${role}: --held required for a different target harness`);
    }
    const registered = record.conversations[harness];
    const freshId = registered ? undefined : options.fresh?.[role];
    const id = registered ?? freshId;
    const { cwd, worktree } = record;
    const appId = appForRole(record);
    const tmuxSession = `${harness}-${namespace}`;
    const name = sessionName(record);
    const titlePrefix = settings?.claude?.remoteControlTitlePrefix;
    // Remote Control is a Claude launch option. Codex attaches to the control socket instead.
    const remoteControl = harness === "claude" && settings?.claude?.remoteControl === true;
    const target = `${tmuxSession}:${name}`;
    if (targets.has(target)) {
      throw new Error(`Duplicate launch target ${target}`);
    }
    targets.add(target);
    const session: Session = {
      role,
      appId,
      effectiveHarness: effective,
      harness,
      id: id ?? null,
      cwd,
      worktree,
      tmuxSession,
      name,
      ...(freshId ? { registered: false as const } : {}),
      ...(remoteControl ? { remoteControl: true } : {}),
      ...(remoteControl && titlePrefix ? { remoteControlTitle: `${titlePrefix}: ${name}` } : {}),
    };
    // Coordination Kit owns bindings: an unbound role has no session to inspect.
    if (!id) {
      const reason =
        options.create && harness === "codex"
          ? "no registered codex conversation, and Workspace Kit cannot create a Codex thread. " +
            "Launch Codex in the role's tmux window and run " +
            `${coordinationCommand(roleList.root)} join ${role} there`
          : `no registered ${harness} conversation`;
      if (!options.includeUnbound) {
        throw new Error(`${role}: ${reason}`);
      }
      return { ...session, state: "unbound", reason };
    }
    const sameConversation = (frontend: ProcessInfo) =>
      frontend.harness === harness && frontend.id === id;
    const previous = options.previousSession;
    const isPreviousPane = (pane: Pane) =>
      previous?.state === "live" &&
      previous.role === role &&
      previous.harness === harness &&
      previous.id === id &&
      previous.pane === pane.pane;
    const relevant = panes.filter(
      (p) =>
        p.id === id ||
        isPreviousPane(p) ||
        (p.session === tmuxSession &&
          ((p.role === role && p.harness === harness) || p.name === name)) ||
        p.frontends.some(sameConversation),
    );
    const owners = processes.filter(sameConversation);
    const verifiedShell = (pane: Pane) =>
      (pane.role === role && pane.harness === harness && pane.id === id) ||
      (isPreviousPane(pane) &&
        (!pane.role || pane.role === role) &&
        (!pane.harness || pane.harness === harness) &&
        (!pane.id || pane.id === id));
    let state: SessionState = "missing";
    let reason;
    const live = relevant.filter((p) => !p.dead);
    const [first] = live;
    const unreadableOwner = processes.find(
      (p) =>
        p.unreadable &&
        p.harness === harness &&
        (p.id === id ||
          (!p.id &&
            (p.cwd === cwd ||
              live.some((pane) => pane.frontends.some((frontend) => frontend.pid === p.pid))))),
    );
    if (unreadableOwner) {
      state = "blocked";
      reason = `Cannot read ${unreadableOwner.unreadable} for possible owner PID ${unreadableOwner.pid}`;
    } else if (relevant.length > 1 || owners.length > 1) {
      state = "blocked";
      reason = "Multiple candidate panes or frontend processes";
    } else if (
      first &&
      first.shell &&
      !first.frontends.length &&
      owners.length === 0 &&
      verifiedShell(first)
    ) {
      // An exact session whose frontend exited back to its shell is relaunchable.
      state = "dead";
    } else if (first) {
      const matchesRoot = (frontend: ProcessInfo) =>
        sameConversation(frontend) && frontend.cwd === cwd;
      state =
        first.frontends.filter(matchesRoot).length === 1 &&
        first.frontends.every(matchesRoot) &&
        (!first.id || first.id === id) &&
        (!first.role || first.role === role) &&
        (!first.harness || first.harness === harness)
          ? "live"
          : "blocked";
      if (state === "blocked") {
        reason = "Live pane identity is ambiguous; preserve it";
      }
    } else if (owners.length) {
      state = "blocked";
      reason = "Frontend exists outside a verified live pane";
    } else if (relevant[0]) {
      state = verifiedShell(relevant[0]) ? "dead" : "blocked";
      if (state === "blocked") {
        reason = "Dead session lacks exact role, harness and conversation markers";
      }
    }
    const pane = relevant[0];
    return {
      ...session,
      state,
      ...(reason ? { reason } : {}),
      ...(state === "live" && first
        ? {
            remoteRequested: first.frontends[0]?.remoteRequested === true,
            missingMarkers: first.role !== role || !first.harness || !first.id,
          }
        : {}),
      ...(pane ? { pane: pane.pane } : {}),
      ...(state === "dead" && pane && !pane.dead ? { shell: true } : {}),
      marker: marker(roleList.revision, role, harness, id),
    };
  });
}
