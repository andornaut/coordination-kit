import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { codexTitleMatches } from "./codex-title.ts";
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
 * `<short>-<role>`, and the role of a single-role app is the app ID.
 */
export function sessionName(entry: RoleEntry): string {
  return tmuxName(
    entry.role === null ? entry.app : `${entry.short}-${entry.role}`,
    `session name for ${entry.address}`,
  );
}

export function marker(revision: number, role: string, harness: string, id: string): string {
  return `sessions-r${revision}-${createHash("sha256")
    .update(JSON.stringify([role, harness, id]))
    .digest("hex")
    .slice(0, 20)}`;
}

/** Existing markers include the registry revision at which they were written. */
export function managedCodexMarker(pane: Pane, role: string, ids: ReadonlySet<string>): boolean {
  const revision = /^sessions-r(\d+)-[0-9a-f]{20}$/.exec(pane.marker ?? "")?.[1];
  return (
    revision !== undefined &&
    pane.role === role &&
    pane.harness === "codex" &&
    typeof pane.id === "string" &&
    ids.has(pane.id) &&
    [...ids].some((id) => pane.marker === marker(Number(revision), role, "codex", id))
  );
}

export function quote(value: unknown): string {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/**
 * The directory through which `regroup` moves a Claude session that launches in LAUNCH-CWD. It is in
 * the same repository, so it gives the same group. The launch directory itself does not serve: `/cd`
 * adds its instruction files to the conversation, where they stay after the move back. The settings
 * in this directory exclude them.
 */
export const groupDirectory = (launchCwd: string): string =>
  resolve(launchCwd, ".workspace-kit/group");

/**
 * Why `/cd CWD` cannot name a checkout, or null. Claude documents no quoting for `/cd`, so only
 * characters that no parser treats specially are accepted.
 */
export function checkoutPathReason(cwd: string): string | null {
  return cwd.length <= 200 && /^(?:\/[A-Za-z0-9._+-]+)+$/.test(cwd)
    ? null
    : `Claude cannot be moved to ${JSON.stringify(cwd)}: its path must have at most ` +
        "200 characters, only letters, digits, `.`, `_`, `+`, `-` and `/`";
}

// The harnesses start without --add-dir: an added directory in another repository raises a Claude
// directory-trust prompt, and Codex resume rejects the flag.
export type LaunchTarget = Pick<Session, "cwd" | "harness" | "id" | "mode" | "role"> &
  Partial<Session>;

/** The command-line option that requests each launch mode, per harness. */
const MODE_ARGS: Record<Harness, Record<LaunchMode, string[]>> = {
  claude: { bypass: ["--dangerously-skip-permissions"], auto: ["--permission-mode", "auto"] },
  codex: { bypass: ["--dangerously-bypass-approvals-and-sandbox"], auto: ["--approve-for-me"] },
  mistral: {
    bypass: ["--approval-policy", "auto-approve"],
    auto: ["--approval-policy", "smart-approve"],
  },
};

export const CODEX_TITLE_CONFIG = 'tui.terminal_title=["thread-title","thread-id"]';

export function launchArgs(
  session: LaunchTarget,
  socket: string | null,
  initialPrompt?: string,
): string[] {
  // The separator keeps the prompt out of Claude's variadic channel options.
  const prompt = initialPrompt === undefined ? [] : ["--", initialPrompt];
  if (session.harness === "codex") {
    // identity expects `resume` right after the global options, so the mode option follows it.
    return [
      "codex",
      "-c",
      CODEX_TITLE_CONFIG,
      "resume",
      ...MODE_ARGS.codex[session.mode],
      "--remote",
      `unix://${socket}`,
      "-C",
      session.cwd,
      session.id ?? "",
      ...prompt,
    ];
  }
  if (session.harness === "mistral") {
    return [
      "vibe",
      session.create ? "--session-id" : "--resume",
      session.id ?? "",
      ...MODE_ARGS.mistral[session.mode],
      "--workdir",
      session.cwd,
      ...prompt,
    ];
  }
  if (session.harness !== "claude") {
    throw new Error("Invalid harness");
  }

  const { cwd, launchCwd } = session;
  if (launchCwd !== undefined) {
    // A prompt would run in the launch directory. Text follows the move: through the inbox, or for a
    // held handoff target through its launch settings.
    const reason =
      initialPrompt === undefined
        ? checkoutPathReason(cwd)
        : "a session that moves to its checkout takes no launch prompt";
    if (reason) {
      throw new Error(`${session.role}: ${reason}`);
    }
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
  if (session.settingsFile) {
    args.push("--settings", session.settingsFile);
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
  return [...args, ...prompt];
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
    session.harness === "mistral" ||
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
const INTERNAL_FIELDS = new Set([
  "busy",
  "frontendCwd",
  "frontendPid",
  "missingMarkers",
  "problemCode",
  "remoteRequested",
  "requestedMode",
  "threadTitleConfigured",
]);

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
  threadTitleConfigured?: true;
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
  if (binary === "vibe" || binary === "vibe-rs") {
    const fresh = optionValue(argv, "--session-id");
    const resume = optionValue(argv, "--resume");
    const id = fresh ?? resume;
    if ((fresh && resume) || !id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
      return null;
    }
    const approval = optionValue(argv, "--approval-policy");
    return {
      harness: "mistral",
      id,
      remoteRequested: false,
      mode: requestedMode(approval === "auto-approve", approval === "smart-approve"),
    };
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
          ...(argv.filter((arg) => arg.startsWith("tui.terminal_title=")).length === 1 &&
          argv.includes(CODEX_TITLE_CONFIG)
            ? { threadTitleConfigured: true as const }
            : {}),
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

const HOOKS_DISABLED_REASON =
  "Launches in its checkout: Claude settings disable the hooks that deliver a handoff prompt " +
  "after a launch from the workspace root";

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
  requireNamedPane?: boolean;
  /** Held Claude handoff targets that launch in their checkout because settings disable hooks. */
  hooksDisabled?: ReadonlySet<string>;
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
  const { tmuxSessionSuffix } = settings;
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
    const moves = harness === "claude" && record.claudeLaunchCwd !== cwd;
    const hooksOff = options.hooksDisabled?.has(role) === true;
    const launchCwd = moves && !hooksOff ? record.claudeLaunchCwd : undefined;
    const appId = appForRole(record);
    const tmuxSession = `${harness}-${tmuxSessionSuffix}`;
    const name = sessionName(record);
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
      ...(launchCwd === undefined ? {} : { launchCwd }),
      ...(moves && hooksOff ? { launchReason: HOOKS_DISABLED_REASON } : {}),
      tmuxSession,
      name,
      title: name,
      ...(freshId ? { registered: false as const } : {}),
      ...(remoteControl ? { remoteControl: true, remoteControlTitle: name } : {}),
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
    const oldCodex = (candidate: string | null | undefined) =>
      harness === "codex" &&
      id === record.conversations.codex &&
      typeof candidate === "string" &&
      (record.codexResetFrom ?? []).includes(candidate);
    const managedMistral = (pane: Pane): boolean => {
      const revision = /^sessions-r(\d+)-[0-9a-f]{20}$/.exec(pane.marker ?? "")?.[1];
      return (
        harness === "mistral" &&
        pane.session === tmuxSession &&
        pane.name === name &&
        pane.role === role &&
        pane.harness === "mistral" &&
        typeof pane.id === "string" &&
        revision !== undefined &&
        pane.marker === marker(Number(revision), role, "mistral", pane.id)
      );
    };
    const mistralMatches = (pane: Pane, frontend: ProcessInfo): boolean => {
      const proof = record.mistralSession;
      return (
        harness === "mistral" &&
        proof !== null &&
        managedMistral(pane) &&
        proof.nativeId === id &&
        proof.cwd === cwd &&
        frontend.harness === "mistral" &&
        frontend.cwd === cwd &&
        proof.pid === frontend.pid &&
        /^\d+$/.test(proof.startTime) &&
        proof.startTime === frontend.startTime
      );
    };
    // Retain possible old argv owners from an exact managed Vibe marker. Without a current
    // native proof they block an unsafe relaunch rather than becoming verified live sessions.
    const mistralMarkerIds = new Set(panes.filter(managedMistral).map((pane) => pane.id));
    const sameConversation = (frontend: ProcessInfo) =>
      frontend.harness === harness &&
      (own(frontend.id) ||
        oldCodex(frontend.id) ||
        (harness === "mistral" &&
          (mistralMarkerIds.has(frontend.id) ||
            panes.some((pane) => mistralMatches(pane, frontend)))));
    const markedCodex = (pane: Pane) =>
      harness === "codex" &&
      typeof pane.id === "string" &&
      (own(pane.id) || oldCodex(pane.id)) &&
      pane.session === tmuxSession &&
      pane.name === name &&
      managedCodexMarker(pane, role, new Set([id, ...(record.codexResetFrom ?? [])]));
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
        oldCodex(p.id) ||
        isPreviousPane(p) ||
        (p.session === tmuxSession &&
          ((p.role === role && p.harness === harness) || p.name === name)) ||
        p.frontends.some(sameConversation),
    );
    const owners = processes.filter(sameConversation);
    const verifiedShell = (pane: Pane) =>
      (pane.role === role && pane.harness === harness && own(pane.id)) ||
      markedCodex(pane) ||
      (pane.dead === true && managedMistral(pane)) ||
      (isPreviousPane(pane) &&
        (!pane.role || pane.role === role) &&
        (!pane.harness || pane.harness === harness) &&
        (!pane.id || own(pane.id)));
    let state: SessionState = "missing";
    let reason;
    let problemCode: Session["problemCode"];
    const live = relevant.filter((p) => !p.dead);
    const [first] = live;
    const unreadableOwner = processes.find(
      (p) =>
        p.unreadable &&
        p.harness === harness &&
        (own(p.id) ||
          (harness === "mistral" && mistralMarkerIds.has(p.id)) ||
          (!p.id &&
            (p.cwd === cwd ||
              live.some((pane) => pane.frontends.some((frontend) => frontend.pid === p.pid))))),
    );
    if (unreadableOwner) {
      state = "blocked";
      reason = `Cannot read ${unreadableOwner.unreadable} for possible owner PID ${unreadableOwner.pid}`;
    } else if (
      options.requireNamedPane &&
      relevant.some((p) => p.session !== tmuxSession || p.name !== name)
    ) {
      state = "blocked";
      reason = "Exact owner is outside its named pane; preserve it";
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
      const matches = (directory: string) => (frontend: ProcessInfo) =>
        sameConversation(frontend) &&
        frontend.cwd === directory &&
        (harness !== "mistral" || mistralMatches(first, frontend)) &&
        (harness !== "codex" ||
          (!frontend.threadTitleConfigured && !oldCodex(frontend.id)) ||
          (frontend.threadTitleConfigured &&
            codexTitleMatches(first.title, id) &&
            (!oldCodex(frontend.id) || (markedCodex(first) && frontend.remoteRequested === true))));
      const runsIn = (directory: string) =>
        first.frontends.filter(matches(directory)).length === 1 &&
        first.frontends.every(matches(directory)) &&
        (!first.id ||
          own(first.id) ||
          markedCodex(first) ||
          first.frontends.some((frontend) => mistralMatches(first, frontend))) &&
        (!first.role || first.role === role) &&
        (!first.harness || first.harness === harness);
      state = runsIn(cwd) ? "live" : "blocked";
      if (state === "blocked" && launchCwd !== undefined && runsIn(launchCwd)) {
        problemCode = "checkout-not-reached";
        reason = `Frontend is in its launch directory ${launchCwd}, not its checkout ${cwd}; preserve it`;
      } else if (
        state === "blocked" &&
        launchCwd !== undefined &&
        runsIn(groupDirectory(launchCwd))
      ) {
        problemCode = "checkout-not-reached";
        reason = `Frontend is in ${groupDirectory(launchCwd)}, not its checkout ${cwd}; preserve it`;
      } else if (state === "blocked") {
        reason =
          harness === "mistral"
            ? "Vibe native session identity is unverified; preserve it"
            : "Live pane identity is ambiguous; preserve it";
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
      ...(problemCode ? { problemCode } : {}),
      ...((state === "live" || problemCode) && first?.frontends[0]?.pid !== undefined
        ? {
            frontendPid: first.frontends[0].pid,
            frontendCwd: String(first.frontends[0].cwd),
            remoteRequested: first.frontends[0].remoteRequested === true,
          }
        : {}),
      ...(state === "live" && first
        ? {
            remoteRequested: first.frontends[0]?.remoteRequested === true,
            requestedMode: first.frontends[0]?.mode ?? null,
            ...(first.frontends[0]?.threadTitleConfigured
              ? { threadTitleConfigured: true as const }
              : {}),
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
