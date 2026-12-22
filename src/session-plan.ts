import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { codexTitleMatches } from "./codex-title.ts";
import { CONVERSATION_ID, sessionEntry } from "./coordination-cli.ts";
import { CHANNEL_SERVER } from "./pane-prompt.ts";
import type {
  CrewList,
  Harness,
  LaunchMode,
  Pane,
  ProcessInfo,
  Session,
  SessionEntry,
  SessionSettings,
  SessionState,
} from "./types.ts";

export const verification =
  "Native project, pending questions, quota, HOLD and Remote Control connection " +
  "require supported native verification by the caller.";

/** A tmux session or window name Workspace Kit accepts: no `.` or `:`, which tmux targets use. */
export const TMUX_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
export const TMUX_NAME_RULE = "use letters, digits, hyphens or underscores";

/** The marker of a pane that Workspace Kit launched for this session and conversation. */
export function marker(name: string, harness: string, conversation: string): string {
  return `session-${createHash("sha256")
    .update(JSON.stringify([name, harness, conversation]))
    .digest("hex")
    .slice(0, 20)}`;
}

/**
 * Whether Workspace Kit launched PANE for the session NAME. The marker can name another of its
 * CONVERSATIONS than the pane does, when a change of the markers was cut off.
 */
export function managedPane(
  pane: Pane,
  name: string,
  harness: Harness,
  conversations: ReadonlySet<string>,
): boolean {
  return (
    pane.window === name &&
    pane.name === name &&
    pane.harness === harness &&
    typeof pane.conversation === "string" &&
    [pane.conversation, ...conversations].some(
      (conversation) => pane.marker === marker(name, harness, conversation),
    )
  );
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
export type LaunchTarget = Pick<Session, "conversation" | "cwd" | "harness" | "mode" | "name"> &
  Partial<Session>;

/** The command-line option that requests each launch mode, per harness that has them. */
const MODE_ARGS: Record<Exclude<Harness, "pi" | "pi-roam">, Record<LaunchMode, string[]>> = {
  claude: { bypass: ["--dangerously-skip-permissions"], auto: ["--permission-mode", "auto"] },
  codex: { bypass: ["--dangerously-bypass-approvals-and-sandbox"], auto: ["--approve-for-me"] },
  mistral: {
    bypass: ["--approval-policy", "auto-approve"],
    auto: ["--approval-policy", "smart-approve"],
  },
};

export const CODEX_TITLE_CONFIG = 'tui.terminal_title=["thread-title","thread-id"]';

export function launchArgs(session: LaunchTarget, socket: string | null): string[] {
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
      session.conversation,
    ];
  }
  if (session.harness === "mistral") {
    return [
      "vibe",
      session.create ? "--session-id" : "--resume",
      session.conversation,
      ...MODE_ARGS.mistral[session.mode],
      "--workdir",
      session.cwd,
    ];
  }
  if (session.harness === "pi") {
    if (session.extension === undefined) {
      throw new Error(`${session.name}: Pi needs Coordination Kit's extension`);
    }
    // The option reopens the conversation in the working directory, or creates it.
    return [
      "pi",
      ...["--session-id", session.conversation, "--name", session.name],
      ...["--extension", session.extension],
    ];
  }
  if (session.harness !== "claude") {
    throw new Error("Invalid harness");
  }

  const reason = session.launchCwd === undefined ? null : checkoutPathReason(session.cwd);
  if (reason) {
    throw new Error(`${session.name}: ${reason}`);
  }
  const args = [
    "claude",
    session.create ? "--session-id" : "--resume",
    session.conversation,
    "--name",
    session.name,
    ...MODE_ARGS.claude[session.mode],
  ];
  if (session.remoteControl) {
    args.push("--remote-control", session.name);
  }
  if (session.settingsFile) {
    args.push("--settings", session.settingsFile);
  }
  if (session.channelConfig) {
    args.push(
      "--mcp-config",
      session.channelConfig,
      "--dangerously-load-development-channels",
      `server:${CHANNEL_SERVER}`,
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
    session.harness === "mistral" ||
    session.harness === "pi" ||
    session.harness === "pi-roam" ||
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
  "frontendStartTime",
  "missingMarkers",
  "owner",
  "problemCode",
  "remoteRequested",
  "requestedMode",
  "threadTitleConfigured",
  "work",
]);

/** A session as reports show it: without the internal fields. */
export const reportedSession = <S extends object>(session: S): S =>
  Object.fromEntries(Object.entries(session).filter(([key]) => !INTERNAL_FIELDS.has(key))) as S;

export interface FrontendIdentity {
  harness: Harness;
  conversation: string | undefined;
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
          conversation: argv[index + 1],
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
    if ((fresh && resume) || !id || !CONVERSATION_ID.test(id)) {
      return null;
    }
    const approval = optionValue(argv, "--approval-policy");
    return {
      harness: "mistral",
      conversation: id,
      remoteRequested: false,
      mode: requestedMode(approval === "auto-approve", approval === "smart-approve"),
    };
  }
  if (binary === "pi") {
    // Pi blanks its arguments, so only Coordination Kit's proof names the conversation.
    return { harness: "pi", conversation: undefined, remoteRequested: false, mode: "bypass" };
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
          conversation: ids[0],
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
 * The conversations that name ENTRY's session in a command line, a pane marker or a Codex title: the
 * current one and those it was cleared or reset from, which a running frontend keeps showing.
 */
export const conversationsOf = ({
  clearedFrom,
  codexResetFrom,
  conversation,
}: SessionEntry): Set<string> => new Set([conversation, ...clearedFrom, ...codexResetFrom]);

export interface PlanOptions {
  names: string[];
  settings: SessionSettings;
}

/**
 * Plan each of the sessions NAMES from PANES and PROCESSES. A session is identified by its
 * conversation and its name, never by its directory, which it shares with the others of its crew.
 */
export function plan(
  crewList: CrewList,
  { names, settings }: PlanOptions,
  panes: Pane[],
  processes: ProcessInfo[],
): Session[] {
  return names.map((name) => planSession(sessionEntry(crewList, name), settings, panes, processes));
}

function planSession(
  entry: SessionEntry,
  settings: SessionSettings,
  panes: Pane[],
  processes: ProcessInfo[],
): Session {
  const { claudeLaunchCwd, conversation, crew, cwd, harness, lead, name } = entry;
  const launchCwd = harness === "claude" && claudeLaunchCwd !== cwd ? claudeLaunchCwd : undefined;
  const tmuxSession = `${harness}-${settings.tmuxSessionSuffix}`;
  const session: Session = {
    name,
    crew,
    lead,
    harness,
    conversation,
    cwd,
    ...(launchCwd === undefined ? {} : { launchCwd }),
    tmuxSession,
    // Remote Control is a Claude launch option. Codex attaches to the control socket instead.
    ...(harness === "claude" && settings.claude.remoteControl ? { remoteControl: true } : {}),
    mode: settings[harness].mode,
  };
  const lineage = conversationsOf(entry);
  const own = (candidate: string | null | undefined): boolean =>
    typeof candidate === "string" && lineage.has(candidate);
  const inWindow = (pane: Pane) => pane.tmuxSession === tmuxSession && pane.window === name;
  const managed = (pane: Pane) => inWindow(pane) && managedPane(pane, name, harness, lineage);
  // Coordination Kit proves the frontend of the current conversation of Vibe and Pi, whatever its
  // command line says.
  const needsProof = harness === "mistral" || harness === "pi";
  const proof = needsProof && entry.frontend?.conversation === conversation ? entry.frontend : null;
  const proves = (frontend: ProcessInfo): boolean =>
    frontend.harness === harness &&
    proof?.pid === frontend.pid &&
    proof?.startTime === frontend.startTime;
  const proven = (pane: Pane, frontend: ProcessInfo): boolean =>
    managed(pane) && proves(frontend) && proof?.cwd === cwd;
  // Without a current proof, an old Vibe conversation in the session's own pane blocks a relaunch.
  const marked = new Set(
    harness === "mistral" ? panes.filter(managed).map((pane) => pane.conversation) : [],
  );
  const ownFrontend = (frontend: ProcessInfo): boolean =>
    frontend.harness === harness &&
    (own(frontend.conversation) ||
      (frontend.conversation !== undefined && marked.has(frontend.conversation)) ||
      (harness === "pi" && proves(frontend)) ||
      panes.some((pane) => proven(pane, frontend)));
  const candidates = panes.filter(
    (pane) =>
      own(pane.conversation) ||
      inWindow(pane) ||
      (pane.tmuxSession === tmuxSession && pane.name === name && pane.harness === harness) ||
      pane.frontends.some(ownFrontend),
  );
  const owners = processes.filter(ownFrontend);
  const live = candidates.filter((pane) => !pane.dead);
  const [pane] = candidates;
  const [first] = live;
  const [frontend] = first?.frontends ?? [];
  // The frontend of this pane has exited, so the pane can launch the session again.
  const reusable = (exited: Pane): boolean =>
    (exited.name === name && exited.harness === harness && own(exited.conversation)) ||
    // A dead pane in the session's window, or with its conversation under an earlier name, has nothing
    // left to preserve.
    (exited.dead === true && (inWindow(exited) || own(exited.conversation)));
  /** Whether the one frontend of the live pane is verified in DIRECTORY. */
  const runsIn = (directory: string): boolean =>
    first?.frontends.length === 1 &&
    frontend !== undefined &&
    ownFrontend(frontend) &&
    frontend.cwd === directory &&
    (!needsProof || proven(first, frontend)) &&
    (harness !== "codex" || codexTitled(first, frontend)) &&
    (!first.conversation || own(first.conversation) || proven(first, frontend)) &&
    (!first.name || first.name === name) &&
    (!first.harness || first.harness === harness);
  /** Whether the title shows the current conversation. An earlier one needs the exact markers. */
  const codexTitled = (titled: Pane, shown: ProcessInfo): boolean => {
    const current = shown.conversation === conversation;
    return shown.threadTitleConfigured
      ? codexTitleMatches(titled.title, conversation) &&
          (current || (managed(titled) && shown.remoteRequested === true))
      : current;
  };
  // A frontend whose conversation cannot be read could be this session unless another pane has it.
  const unreadable = processes.find(
    (process) =>
      process.unreadable &&
      process.harness === harness &&
      (own(process.conversation) ||
        (!process.conversation &&
          (first?.frontends.some(({ pid }) => pid === process.pid) ||
            (!owners.length && process.cwd === cwd)))),
  );
  const outcome = (): {
    state: SessionState;
    reason?: string;
    problemCode?: "checkout-not-reached";
  } => {
    const blocked = (reason: string) => ({ state: "blocked" as const, reason });
    if (unreadable) {
      return blocked(
        `Cannot read ${unreadable.unreadable} for possible owner PID ${unreadable.pid}`,
      );
    }
    if (candidates.length > 1 || owners.length > 1) {
      return blocked("Multiple candidate panes or frontend processes");
    }
    if (first) {
      if (first.shell && !frontend && !owners.length && reusable(first)) {
        return { state: "dead" };
      }
      if (runsIn(cwd)) {
        return { state: "live" };
      }
      const stranded =
        launchCwd === undefined ? undefined : [launchCwd, groupDirectory(launchCwd)].find(runsIn);
      if (stranded !== undefined) {
        return {
          ...blocked(
            `Frontend is in ${stranded}, not its checkout ${cwd}. ` +
              `Run workspace-kit start ${session.crew} --harness ${harness}`,
          ),
          problemCode: "checkout-not-reached",
        };
      }
      return blocked(
        needsProof
          ? `${harness === "pi" ? "Pi" : "Vibe"} native session identity is unverified; preserve it`
          : "Live pane identity is ambiguous; preserve it",
      );
    }
    if (owners.length) {
      return blocked("Frontend exists outside a verified live pane");
    }
    if (!pane) {
      return { state: "missing" };
    }
    return reusable(pane)
      ? { state: "dead" }
      : blocked("The dead pane does not belong to this session");
  };
  const result = outcome();
  // Without its proof, as at the trust question, the Pi in the session's own pane is still its frontend.
  const piOwner = (found: ProcessInfo): boolean =>
    harness === "pi" &&
    (proves(found) ||
      (proof === null &&
        panes.some(
          ({ frontends, ...rest }) =>
            managed({ frontends, ...rest }) && frontends.length === 1 && frontends[0] === found,
        )));
  const named = processes.filter(
    (found) => found.harness === harness && (own(found.conversation) || piOwner(found)),
  );
  const [owner] = named;
  // Keys reach the one frontend of a pane, never a client that another one runs as a child.
  const ownerPane = panes.find(
    ({ frontends }) => frontends.length === 1 && frontends[0]?.pid === owner?.pid,
  );
  const verified = result.state === "live" || result.problemCode !== undefined;
  return {
    ...session,
    ...result,
    ...(verified && frontend?.pid !== undefined
      ? {
          frontendPid: frontend.pid,
          frontendStartTime: frontend.startTime,
          frontendCwd: String(frontend.cwd),
          remoteRequested: frontend.remoteRequested === true,
        }
      : {}),
    ...(result.state === "live" && first
      ? {
          remoteRequested: frontend?.remoteRequested === true,
          requestedMode: frontend?.mode ?? null,
          ...(frontend?.threadTitleConfigured ? { threadTitleConfigured: true as const } : {}),
          // Markers that name an earlier conversation are repaired to the current one.
          missingMarkers:
            first.name !== name || !first.harness || first.conversation !== conversation,
        }
      : {}),
    ...(pane ? { pane: pane.pane } : {}),
    ...(!unreadable && named.length === 1 && owner?.pid !== undefined && owner.startTime
      ? {
          owner: {
            pid: owner.pid,
            startTime: owner.startTime,
            ...(ownerPane ? { pane: ownerPane.pane } : {}),
          },
        }
      : {}),
    ...(result.state === "dead" && pane && !pane.dead ? { shell: true } : {}),
    marker: marker(name, harness, conversation),
  };
}
