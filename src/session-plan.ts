import { createHash } from "node:crypto";

import { resolveAddresses, roleEntry } from "./coordination-cli.ts";
import { coordinationCommand } from "./installed-kits.ts";
import type {
  Harness,
  LaunchMode,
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

/** The app of a named role, or null for a single-role app (kits, the workspace role). */
export function appForRole(entry: RoleEntry): string | null {
  return entry.role === null ? null : entry.app;
}

/**
 * The name of a role's session, which names its tmux window. A role of an app with named roles is
 * `<short>-<role>`, and the role of a single-role app is `<short>`, where `<short>` is the app's
 * short name from `role list`.
 */
export function sessionName(entry: RoleEntry): string {
  return tmuxName(
    entry.role === null ? entry.short : `${entry.short}-${entry.role}`,
    `session name for ${entry.address}`,
  );
}

/**
 * The name a harness shows for a session: its Claude `--name` and Remote Control title, and its
 * Codex thread name. It is `NAMESPACE: NAME`, or NAME alone when NAME is the namespace.
 */
export function sessionTitle(namespace: string, name: string): string {
  return name === namespace ? name : `${namespace}: ${name}`;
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

// Both harnesses start in the role's working directory without --add-dir: an added directory in
// another repository raises a Claude directory-trust prompt, and Codex resume rejects the flag.
export type LaunchTarget = Pick<Session, "cwd" | "harness" | "id" | "mode" | "role"> &
  Partial<Session>;

/** The command-line option that requests each launch mode, per harness. */
const MODE_ARGS: Record<Harness, Record<LaunchMode, string[]>> = {
  claude: { bypass: ["--dangerously-skip-permissions"], auto: ["--permission-mode", "auto"] },
  codex: { bypass: ["--dangerously-bypass-approvals-and-sandbox"], auto: ["--approve-for-me"] },
};

export function launchArgs(session: LaunchTarget, socket: string | null): string[] {
  if (session.harness === "codex") {
    // identity expects `resume` right after the global options, so the mode option follows it.
    return [
      "codex",
      "resume",
      ...MODE_ARGS.codex[session.mode],
      "--remote",
      `unix://${socket}`,
      "-C",
      session.cwd,
      session.id ?? "",
    ];
  }
  if (session.harness !== "claude") {
    throw new Error("Invalid harness");
  }

  const title = session.title ?? session.role;
  const args = [
    "claude",
    session.create ? "--session-id" : "--resume",
    session.id ?? "",
    "--name",
    title,
    ...MODE_ARGS.claude[session.mode],
  ];
  if (session.remoteControl) {
    args.push("--remote-control", title);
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
 * on the control socket, and a Claude frontend with Remote Control when
 * `harnesses.claude.remoteControl` is true.
 */
export function remoteMatches(
  settings: SessionSettings,
  session: Pick<Session, "harness" | "remoteRequested">,
): boolean {
  return (
    session.remoteRequested === true ||
    (session.harness === "claude" && !settings.claude.remoteControl)
  );
}

/** Whether a live frontend runs in the launch mode its harness is configured with. */
export function modeMatches(
  settings: SessionSettings,
  session: Pick<Session, "harness" | "requestedMode">,
): boolean {
  return session.requestedMode === settings[session.harness].mode;
}

/** Session fields Workspace Kit uses internally and leaves out of reports. */
const INTERNAL_FIELDS = new Set(["missingMarkers", "remoteRequested", "requestedMode"]);

/** A session as reports show it: without the internal fields. */
export function reportedSession(session: unknown): unknown {
  if (typeof session !== "object" || session === null || Array.isArray(session)) {
    return session;
  }
  return Object.fromEntries(Object.entries(session).filter(([key]) => !INTERNAL_FIELDS.has(key)));
}

export interface FrontendIdentity {
  harness: Harness;
  id: string | undefined;
  remoteRequested: boolean;
  mode: LaunchMode | null;
}

/** The value of OPTION in ARGV, given as `OPTION VALUE` or `OPTION=VALUE`. */
function optionValue(argv: string[], option: string): string | undefined {
  const index = argv.indexOf(option);
  return index >= 0
    ? argv[index + 1]
    : argv.find((value) => value.startsWith(`${option}=`))?.slice(option.length + 1);
}

/** The launch mode that the bypass and auto options request: null for neither or both. */
function requestedMode(bypass: boolean, auto: boolean): LaunchMode | null {
  if (bypass === auto) {
    return null;
  }
  return bypass ? "bypass" : "auto";
}

// Only exact resume arguments establish frontend identity; names and markers are hints.
export function identity(socket: string | null, argv: string[]): FrontendIdentity | null {
  const binary = argv[0]?.split("/").at(-1);
  if (binary === "claude") {
    const index =
      argv.indexOf("--resume") >= 0 ? argv.indexOf("--resume") : argv.indexOf("--session-id");
    const permissionMode = optionValue(argv, "--permission-mode");
    return index >= 0
      ? {
          harness: "claude",
          id: argv[index + 1],
          remoteRequested: argv.includes("--remote-control"),
          mode: requestedMode(
            argv.includes("--dangerously-skip-permissions") ||
              permissionMode === "bypassPermissions",
            permissionMode === "auto",
          ),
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
    return ids.length === 1
      ? {
          harness: "codex",
          id: ids[0],
          remoteRequested: optionValue(argv, "--remote") === `unix://${socket}`,
          mode: requestedMode(
            argv.includes("--dangerously-bypass-approvals-and-sandbox"),
            argv.includes("--approve-for-me"),
          ),
        }
      : null;
  }
  return null;
}

/**
 * Whether CANDIDATE names the conversation of a role's session on HARNESS, whose ID is ID: it is
 * ID, or, when ID is the role's registered Claude conversation, a conversation the binding was
 * cleared from with `/clear`. A cleared Claude session keeps the old ID in its command line and
 * pane markers.
 */
export function isSessionConversation(
  record: RoleEntry,
  harness: Harness,
  id: string,
  candidate: string | null | undefined,
): boolean {
  return (
    candidate === id ||
    (harness === "claude" &&
      id === record.conversations.claude &&
      typeof candidate === "string" &&
      record.clearedFrom.includes(candidate))
  );
}

export interface PlanOptions {
  roles?: string[];
  /** The target harness of a --handoff; each role's registered harness without one. */
  harness?: Harness | undefined;
  includeUnbound?: boolean;
  /** --handoff --new: create conversations, with a fresh ID per Claude target. */
  create?: boolean;
  fresh?: Record<string, string>;
  settings: SessionSettings;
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
  const { settings } = options;
  const { namespace } = settings;
  const roles = resolveAddresses(roleList, options.roles);
  const targets = new Set<string>();
  return roles.map((role): Session => {
    const record = roleEntry(roleList, role);
    const effective = record.harness;
    const harness = options.harness ?? effective;
    // A fresh ID replaces the registered conversation.
    const freshId = options.fresh?.[role];
    const id = freshId ?? record.conversations[harness];
    const { cwd } = record;
    const appId = appForRole(record);
    const tmuxSession = `${harness}-${namespace}`;
    const name = sessionName(record);
    const title = sessionTitle(namespace, name);
    // Remote Control is a Claude launch option. Codex attaches to the control socket instead.
    const remoteControl = harness === "claude" && settings.claude.remoteControl;
    const { mode } = settings[harness];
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
      tmuxSession,
      name,
      title,
      ...(freshId ? { registered: false as const } : {}),
      ...(remoteControl ? { remoteControl: true, remoteControlTitle: title } : {}),
      mode,
    };
    // Coordination Kit owns bindings: an unbound role has no session to inspect.
    if (!id) {
      const reason =
        options.create && harness === "codex"
          ? "no registered codex conversation, and Workspace Kit cannot create a Codex thread. " +
            "Launch Codex in the role's tmux window and run " +
            `${coordinationCommand(roleList.root)} role join ${role} there`
          : `no registered ${harness} conversation`;
      if (!options.includeUnbound) {
        throw new Error(`${role}: ${reason}`);
      }
      return { ...session, state: "unbound", reason };
    }
    const own = (candidate: string | null | undefined) =>
      isSessionConversation(record, harness, id, candidate);
    const sameConversation = (frontend: ProcessInfo) =>
      frontend.harness === harness && own(frontend.id);
    const previous = options.previousSession;
    const isPreviousPane = (pane: Pane) =>
      previous?.state === "live" &&
      previous.role === role &&
      previous.harness === harness &&
      own(previous.id) &&
      previous.pane === pane.pane;
    const relevant = panes.filter(
      (p) =>
        own(p.id) ||
        isPreviousPane(p) ||
        (p.session === tmuxSession &&
          ((p.role === role && p.harness === harness) || p.name === name)) ||
        p.frontends.some(sameConversation),
    );
    const owners = processes.filter(sameConversation);
    const verifiedShell = (pane: Pane) =>
      (pane.role === role && pane.harness === harness && own(pane.id)) ||
      (isPreviousPane(pane) &&
        (!pane.role || pane.role === role) &&
        (!pane.harness || pane.harness === harness) &&
        (!pane.id || own(pane.id)));
    let state: SessionState = "missing";
    let reason;
    const live = relevant.filter((p) => !p.dead);
    const [first] = live;
    const unreadableOwner = processes.find(
      (p) =>
        p.unreadable &&
        p.harness === harness &&
        (own(p.id) ||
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
        (!first.id || own(first.id)) &&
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
            requestedMode: first.frontends[0]?.mode ?? null,
            // Markers that name a cleared conversation are repaired to the current one.
            missingMarkers: first.role !== role || !first.harness || first.id !== id,
          }
        : {}),
      ...(pane ? { pane: pane.pane } : {}),
      ...(state === "dead" && pane && !pane.dead ? { shell: true } : {}),
      marker: marker(roleList.revision, role, harness, id),
    };
  });
}
