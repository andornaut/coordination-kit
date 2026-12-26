import { createHash } from "node:crypto";

import { sessionLabel } from "../../core/address.ts";
import { CONVERSATION_ID_PATTERN } from "../../core/validate.ts";
import type { Harness } from "../../registry/schema.ts";
import { codexTitleMatches } from "../codex/title.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { CHANNEL_SERVER } from "../panes/prompt.ts";
import { restartCommand, startCommand } from "../problems.ts";
import { sessionEntry } from "../sessionList.ts";
import type {
  Pane,
  PermissionMode,
  ProcessInfo,
  Session,
  SessionSettings,
  SessionState,
} from "../types.ts";
import { workspaceLayout } from "../workspace.ts";

/** The marker of a pane that a launch made for this session and conversation. */
export function marker(name: string, harness: string, conversation: string): string {
  return `session-${createHash("sha256")
    .update(JSON.stringify([name, harness, conversation]))
    .digest("hex")
    .slice(0, 20)}`;
}

/**
 * Whether a launch made PANE for the session NAME. The marker can name another of its
 * CONVERSATIONS than the pane does, when a change of the markers was cut off.
 */
export function managedPane(
  pane: Pane,
  name: string,
  harness: Harness,
  conversations: ReadonlySet<string>,
): boolean {
  return (
    pane.name === name &&
    pane.harness === harness &&
    typeof pane.conversation === "string" &&
    [pane.conversation, ...conversations].some(
      (conversation) => pane.marker === marker(name, harness, conversation),
    )
  );
}

/**
 * The directory through which `regroup` moves a Claude session that launches in LAUNCH-CWD. It is
 * in the same repository, so it gives the same group. The launch directory itself does not serve:
 * `/cd` adds its instruction files to the conversation, where they stay after the move back. The
 * settings in this directory exclude them.
 */
export const groupDirectory = (launchCwd: string): string =>
  `${workspaceLayout({ root: launchCwd }).stateDir}/group`;

/**
 * Why `/cd CWD` cannot name a working directory, or null. Claude documents no quoting for `/cd`, so
 * only characters that no parser treats specially are accepted.
 */
export function movePathReason(cwd: string): string | null {
  return cwd.length <= 200 && /^(?:\/[A-Za-z0-9._+-]+)+$/.test(cwd)
    ? null
    : `Claude cannot be moved to ${JSON.stringify(cwd)}: its path must have at most ` +
        "200 characters, only letters, digits, `.`, `_`, `+`, `-` and `/`";
}

type LaunchTarget = Pick<
  Session,
  "conversation" | "cwd" | "address" | "harness" | "mode" | "title"
> &
  Partial<Session>;

/** The command-line option that requests each permission mode, per harness that has them. */
const MODE_ARGS: Record<Exclude<Harness, "pi" | "pi-roam">, Record<PermissionMode, string[]>> = {
  claude: { bypass: ["--dangerously-skip-permissions"], auto: ["--permission-mode", "auto"] },
  codex: { bypass: ["--dangerously-bypass-approvals-and-sandbox"], auto: ["--approve-for-me"] },
  vibe: {
    bypass: ["--approval-policy", "auto-approve"],
    auto: ["--approval-policy", "smart-approve"],
  },
};

export const CODEX_TITLE_CONFIG = 'tui.terminal_title=["thread-title","thread-id"]';

/** The option that gives a new conversation its model. A resumed one keeps its own. */
const modelArgs = ({ model }: LaunchTarget): string[] =>
  model === undefined ? [] : ["--model", model];

// The harnesses start without --add-dir: an added directory in another repository raises a Claude
// directory-trust prompt, and Codex resume rejects the flag.
export function launchArgs(session: LaunchTarget, socket: string): string[] {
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
  if (session.harness === "vibe") {
    return [
      "vibe",
      session.create ? "--session-id" : "--resume",
      session.conversation,
      ...MODE_ARGS.vibe[session.mode],
      ...modelArgs(session),
      "--workdir",
      session.cwd,
    ];
  }
  if (session.harness === "pi") {
    if (session.extension === undefined) {
      throw new Error(`${sessionLabel(session)}: Pi needs Coordination Kit's extension`);
    }
    // The option reopens the conversation in the working directory, or creates it.
    return [
      "pi",
      ...["--session-id", session.conversation, "--name", session.title],
      ...["--extension", session.extension],
      ...modelArgs(session),
    ];
  }
  if (session.harness !== "claude") {
    throw new Error("Invalid harness");
  }

  const reason = session.launchCwd === undefined ? null : movePathReason(session.cwd);
  if (reason) {
    throw new Error(`${sessionLabel(session)}: ${reason}`);
  }
  const args = [
    "claude",
    session.create ? "--session-id" : "--resume",
    session.conversation,
    "--name",
    session.title,
    ...MODE_ARGS.claude[session.mode],
    ...modelArgs(session),
  ];
  if (session.remoteControl) {
    args.push("--remote-control", session.title);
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
 * The permission mode of HARNESS. Pi and Pi Roam have no permission prompts, so they always bypass
 * them.
 */
export const harnessMode = (
  { mode }: Pick<SessionSettings, "mode">,
  harness: Harness,
): PermissionMode => (harness === "pi" || harness === "pi-roam" ? "bypass" : mode);

/**
 * The setting that the live SESSION runs without, with the command that applies it, or null. Its
 * command line shows the permission mode, Claude's Remote Control and Codex's control socket.
 */
export function unappliedSetting(
  settings: SessionSettings,
  session: Pick<Session, "address" | "harness" | "remoteRequested" | "requestedMode">,
): string | null {
  const { harness, remoteRequested, requestedMode } = session;
  const restart = `run ${restartCommand(session)}`;
  if (harness === "claude" && settings.claude.remoteControl && !remoteRequested) {
    return `runs without Remote Control, which the launch settings turn on. To apply it, ${restart}`;
  }
  if (harness === "codex" && !remoteRequested) {
    return `is not connected to the Codex control socket. To connect it, ${restart}`;
  }
  const mode = harnessMode(settings, harness);
  return requestedMode === mode
    ? null
    : `does not run in the configured ${mode} mode. To apply it, ${restart}`;
}

/**
 * Whether SESSION does not run. A dead pane can be left of it, which the next launch uses again.
 */
export const isStopped = ({ state }: Pick<Session, "state">): boolean =>
  state === "dead" || state === "missing";

/** The session fields that reports leave out. */
const INTERNAL_FIELDS = new Set([
  "created",
  "busy",
  "frontendCwd",
  "frontendPid",
  "frontendStartTime",
  "marker",
  "missingMarkers",
  "owner",
  "problemCode",
  "prompt",
  "remoteRequested",
  "requestedMode",
  "shell",
  "threadTitleConfigured",
  "title",
  "work",
]);

/**
 * A session as reports show it: without the internal fields, and `stopped` when it does not run.
 * Its `pane` shows whether one is left.
 */
export const reportedSession = <S extends { state?: string }>(session: S): S => ({
  ...(Object.fromEntries(
    Object.entries(session).filter(([key]) => !INTERNAL_FIELDS.has(key)),
  ) as S),
  ...(isStopped(session as Pick<Session, "state">) ? { state: "stopped" } : {}),
});

interface FrontendIdentity {
  harness: Harness;
  conversation: string | undefined;
  remoteRequested: boolean;
  mode: PermissionMode | null;
  threadTitleConfigured?: true;
}

/** The value of OPTION in ARGV, given as `OPTION VALUE` or `OPTION=VALUE`. */
function optionValue(argv: string[], option: string): string | undefined {
  const index = argv.indexOf(option);
  return index >= 0
    ? argv[index + 1]
    : argv.find((value) => value.startsWith(`${option}=`))?.slice(option.length + 1);
}

/** The permission mode that the bypass and auto options request: null for neither or both. */
function requestedMode(bypass: boolean, auto: boolean): PermissionMode | null {
  if (bypass === auto) {
    return null;
  }
  return bypass ? "bypass" : "auto";
}

/**
 * The frontend that the command line ARGV runs, or null. Only the exact options that open a
 * conversation identify it.
 */
export function identity(socket: string, argv: string[]): FrontendIdentity | null {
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
    if ((fresh && resume) || !id || !CONVERSATION_ID_PATTERN.test(id)) {
      return null;
    }
    const approval = optionValue(argv, "--approval-policy");
    return {
      harness: "vibe",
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
 * The conversations that name ENTRY's session in a command line, a pane marker or a Codex title:
 * the current one and those it was cleared or reset from, which a running frontend keeps showing.
 */
export const conversationsOf = ({
  clearedFrom,
  codexResetFrom,
  conversation,
}: SessionEntry): Set<string> => new Set([conversation, ...clearedFrom, ...codexResetFrom]);

interface PlanOptions {
  names: string[];
  settings: SessionSettings;
}

/**
 * Plan each of the sessions NAMES from PANES and PROCESSES. A session is identified by its
 * conversation and its name, never by its directory or its title, which it shares with the others
 * of its role.
 */
export function plan(
  sessionList: SessionList,
  { names, settings }: PlanOptions,
  panes: Pane[],
  processes: ProcessInfo[],
): Session[] {
  return names.map((name) =>
    planSession(sessionEntry(sessionList, name), settings, panes, processes),
  );
}

/** Which panes and processes belong to the session ENTRY, whose window is in TMUX-SESSION. */
function sessionMatcher(entry: SessionEntry, tmuxSession: string, panes: Pane[]) {
  const { conversation, cwd, harness, name, title } = entry;
  const lineage = conversationsOf(entry);
  const own = (candidate: string | null | undefined): boolean =>
    typeof candidate === "string" && lineage.has(candidate);
  // A project can have the title of another project's role, so the marker decides when there is one.
  const inWindow = (pane: Pane): boolean =>
    pane.tmuxSession === tmuxSession && pane.window === title && (!pane.name || pane.name === name);
  const managed = (pane: Pane): boolean =>
    pane.tmuxSession === tmuxSession && managedPane(pane, name, harness, lineage);
  // Coordination Kit proves the frontend of the current conversation of Vibe and Pi, whatever its
  // command line says.
  const needsProof = harness === "vibe" || harness === "pi";
  const proof = needsProof && entry.frontend?.conversation === conversation ? entry.frontend : null;
  const proves = (frontend: ProcessInfo): boolean =>
    frontend.harness === harness &&
    proof?.pid === frontend.pid &&
    proof?.startTime === frontend.startTime;
  const proven = (pane: Pane, frontend: ProcessInfo): boolean =>
    managed(pane) && proves(frontend) && proof?.cwd === cwd;
  // Without a current proof, an old Vibe conversation in the session's own pane blocks a relaunch.
  const marked = new Set(
    harness === "vibe" ? panes.filter(managed).map((pane) => pane.conversation) : [],
  );
  const ownFrontend = (frontend: ProcessInfo): boolean =>
    frontend.harness === harness &&
    (own(frontend.conversation) ||
      (frontend.conversation !== undefined && marked.has(frontend.conversation)) ||
      (harness === "pi" && proves(frontend)) ||
      panes.some((pane) => proven(pane, frontend)));
  return { inWindow, managed, needsProof, own, ownFrontend, proof, proven, proves };
}

type SessionMatcher = ReturnType<typeof sessionMatcher>;

/** Whether the one frontend of the live PANE is verified as the session ENTRY in DIRECTORY. */
function verifiedIn(
  { conversation, harness, name }: SessionEntry,
  { managed, needsProof, own, ownFrontend, proven }: SessionMatcher,
  pane: Pane,
  directory: string,
): boolean {
  const [frontend] = pane.frontends;
  if (pane.frontends.length !== 1 || !frontend) {
    return false;
  }
  /** Whether the title shows the current conversation. An earlier one needs the exact markers. */
  const codexTitled = (): boolean => {
    const current = frontend.conversation === conversation;
    return frontend.threadTitleConfigured
      ? codexTitleMatches(pane.title, conversation) &&
          (current || (managed(pane) && frontend.remoteRequested === true))
      : current;
  };
  return (
    ownFrontend(frontend) &&
    frontend.cwd === directory &&
    (!needsProof || proven(pane, frontend)) &&
    (harness !== "codex" || codexTitled()) &&
    (!pane.conversation || own(pane.conversation) || proven(pane, frontend)) &&
    (!pane.name || pane.name === name) &&
    (!pane.harness || pane.harness === harness)
  );
}

/** Why a session whose process has no pane, as in a terminal of the user, is blocked. */
export const OUTSIDE_PANE = "The session runs outside a verified live pane";

interface Outcome {
  state: SessionState;
  reason?: string;
  problemCode?: "working-directory-not-reached";
}

/**
 * The state of the session ENTRY by its CANDIDATES, the panes that can be its own, and its OWNERS.
 */
function sessionOutcome(
  entry: SessionEntry,
  matcher: SessionMatcher,
  launchCwd: string | undefined,
  candidates: Pane[],
  owners: ProcessInfo[],
  unreadable: ProcessInfo | undefined,
): Outcome {
  const { cwd, harness, name } = entry;
  const { inWindow, own } = matcher;
  const blocked = (reason: string) => ({ state: "blocked" as const, reason });
  // The frontend of this pane has exited, so the pane can launch the session again.
  const reusable = (exited: Pane): boolean =>
    (exited.name === name && exited.harness === harness && own(exited.conversation)) ||
    // A dead pane in the session's window, or with its conversation under an earlier name, has
    // nothing left to preserve.
    (exited.dead === true && (inWindow(exited) || own(exited.conversation)));
  if (unreadable) {
    return blocked(`Cannot read ${unreadable.unreadable} for possible owner PID ${unreadable.pid}`);
  }
  if (candidates.length > 1 || owners.length > 1) {
    return blocked("Several panes or processes can be the session. Inspect them");
  }
  const [pane] = candidates;
  if (pane && !pane.dead) {
    if (pane.shell && !pane.frontends.length && !owners.length && reusable(pane)) {
      return { state: "dead" };
    }
    const runsIn = (directory: string) => verifiedIn(entry, matcher, pane, directory);
    if (runsIn(cwd)) {
      return { state: "live" };
    }
    const stranded =
      launchCwd === undefined ? undefined : [launchCwd, groupDirectory(launchCwd)].find(runsIn);
    if (stranded !== undefined) {
      return {
        ...blocked(
          `The session runs in ${stranded}, not in its working directory ${cwd}. ` +
            `Run ${startCommand(entry)}`,
        ),
        problemCode: "working-directory-not-reached",
      };
    }
    return blocked(
      harness === "vibe"
        ? "Vibe's identity hooks have not verified the session. Set them up as " +
            "https://github.com/andornaut/coordination-kit/blob/main/docs/guides/run-sessions.md says"
        : harness === "pi"
          ? "Coordination Kit's extension has not verified the Pi session. Inspect its pane"
          : "Live pane identity is ambiguous. Inspect the pane",
    );
  }
  if (owners.length) {
    return blocked(OUTSIDE_PANE);
  }
  if (!pane) {
    return { state: "missing" };
  }
  return reusable(pane)
    ? { state: "dead" }
    : blocked("The dead pane does not belong to this session");
}

/** The only process that belongs to the session, whatever its pane shows; see Session.owner. */
function sessionOwner(
  harness: Harness,
  { managed, own, proof, proves }: SessionMatcher,
  panes: Pane[],
  processes: ProcessInfo[],
): Session["owner"] {
  // Without its proof, as at the trust question, the Pi in the session's own pane is still its
  // frontend.
  const piOwner = (found: ProcessInfo): boolean =>
    harness === "pi" &&
    (proves(found) ||
      (proof === null &&
        panes.some(
          (pane) => managed(pane) && pane.frontends.length === 1 && pane.frontends[0] === found,
        )));
  const named = processes.filter(
    (found) => found.harness === harness && (own(found.conversation) || piOwner(found)),
  );
  const [owner] = named;
  if (named.length !== 1 || owner?.pid === undefined || !owner.startTime) {
    return undefined;
  }
  // Keys reach the one frontend of a pane, never one that another runs as a child.
  const pane = panes.find(
    ({ frontends }) => frontends.length === 1 && frontends[0]?.pid === owner.pid,
  );
  return { pid: owner.pid, startTime: owner.startTime, ...(pane ? { pane: pane.pane } : {}) };
}

function planSession(
  entry: SessionEntry,
  settings: SessionSettings,
  panes: Pane[],
  processes: ProcessInfo[],
): Session {
  const { address, claudeLaunchCwd, conversation, cwd, harness, lead, name, title } = entry;
  const launchCwd = harness === "claude" && claudeLaunchCwd !== cwd ? claudeLaunchCwd : undefined;
  const tmuxSession = `${harness}-${settings.tmuxSessionSuffix}`;
  const matcher = sessionMatcher(entry, tmuxSession, panes);
  const { inWindow, own, ownFrontend } = matcher;
  const candidates = panes.filter(
    (pane) =>
      own(pane.conversation) ||
      inWindow(pane) ||
      (pane.tmuxSession === tmuxSession && pane.name === name && pane.harness === harness) ||
      pane.frontends.some(ownFrontend),
  );
  const owners = processes.filter(ownFrontend);
  const [pane] = candidates;
  const live = candidates.find(({ dead }) => !dead);
  const [frontend] = live?.frontends ?? [];
  // A frontend whose conversation cannot be read could be this session unless another pane has it.
  const unreadable = processes.find(
    (process) =>
      process.unreadable &&
      process.harness === harness &&
      (own(process.conversation) ||
        (!process.conversation &&
          (live?.frontends.some(({ pid }) => pid === process.pid) ||
            (!owners.length && process.cwd === cwd)))),
  );
  const result = sessionOutcome(entry, matcher, launchCwd, candidates, owners, unreadable);
  const owner = unreadable ? undefined : sessionOwner(harness, matcher, panes, processes);
  const verified = result.state === "live" || result.problemCode !== undefined;
  return {
    name,
    title,
    address,
    lead,
    harness,
    conversation,
    cwd,
    ...(launchCwd === undefined ? {} : { launchCwd }),
    tmuxSession,
    // Remote Control is a Claude launch option. Codex attaches to the control socket instead.
    ...(harness === "claude" && settings.claude.remoteControl ? { remoteControl: true } : {}),
    mode: harnessMode(settings, harness),
    ...result,
    ...(verified && frontend?.pid !== undefined
      ? {
          frontendPid: frontend.pid,
          frontendStartTime: frontend.startTime,
          frontendCwd: String(frontend.cwd),
          remoteRequested: frontend.remoteRequested === true,
        }
      : {}),
    ...(result.state === "live" && live
      ? {
          remoteRequested: frontend?.remoteRequested === true,
          requestedMode: frontend?.mode ?? null,
          ...(frontend?.threadTitleConfigured ? { threadTitleConfigured: true as const } : {}),
          // Markers that name an earlier conversation, and an earlier title, are repaired.
          missingMarkers:
            live.name !== name ||
            !live.harness ||
            live.conversation !== conversation ||
            live.window !== title,
        }
      : {}),
    ...(pane ? { pane: pane.pane } : {}),
    ...(owner ? { owner } : {}),
    ...(result.state === "dead" && pane && !pane.dead ? { shell: true } : {}),
    marker: marker(name, harness, conversation),
  };
}
