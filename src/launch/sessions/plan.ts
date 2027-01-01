import { createHash } from "node:crypto";

import { grokConversation } from "../../adapters/grok/session.ts";
import type { ControlSocket } from "../../adapters/shared/endpoints.ts";
import { optionValue } from "../../adapters/shared/process.ts";
import { vibeConversation } from "../../adapters/vibe/session.ts";
import { sessionLabel } from "../../core/address.ts";
import type { Harness } from "../../registry/schema.ts";
import { codexTitle, codexTitleMatches } from "../codex/title.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { CHANNEL_SERVER } from "../panes/prompt.ts";
import { joinCommand, restartCommand, startCommand } from "../problems.ts";
import { codexSocket, sessionEntry } from "../sessionList.ts";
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
 * Whether a launch made PANE for the session NAME with one of its CONVERSATIONS. Workspaces can
 * share a tmux session, so another root's pane can have the same name. The marker can name another
 * of the conversations than the pane does, when a change of the markers was cut off.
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
    conversations.has(pane.conversation) &&
    [...conversations].some((conversation) => pane.marker === marker(name, harness, conversation))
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
  grok: {
    bypass: ["--permission-mode", "bypassPermissions"],
    auto: ["--permission-mode", "auto"],
  },
  vibe: {
    bypass: ["--approval-policy", "auto-approve"],
    auto: ["--approval-policy", "smart-approve"],
  },
};

export const CODEX_TITLE_CONFIG = 'tui.terminal_title=["thread-title","thread-id"]';

/** The options that give the launch the model and the effort that SESSION has. */
const modelArgs = ({ effort, harness, model }: LaunchTarget): string[] => [
  ...(model === undefined ? [] : ["--model", model]),
  ...(effort === undefined ? [] : [harness === "claude" ? "--effort" : "--thinking", effort]),
];

// The harnesses start without --add-dir: an added directory in another repository raises a Claude
// directory-trust prompt, and Codex resume rejects the flag.
export function launchArgs(session: LaunchTarget, socket: ControlSocket): string[] {
  if (session.harness === "codex") {
    // identity expects `resume` right after the global options, so the mode option follows it.
    return [
      "codex",
      "-c",
      CODEX_TITLE_CONFIG,
      // Its question at the start would block the session. The kit updates Codex; see update.ts.
      "-c",
      "check_for_update_on_startup=false",
      "resume",
      ...MODE_ARGS.codex[session.mode],
      "--remote",
      `unix://${codexSocket({ codexControlSocket: socket })}`,
      // Until its first turn, a resume gives a thread the model and effort of the user's defaults.
      ...(session.model === undefined ? [] : ["--model", session.model]),
      ...(session.effort === undefined
        ? []
        : ["-c", `model_reasoning_effort=${JSON.stringify(session.effort)}`]),
      "-C",
      session.cwd,
      session.conversation,
    ];
  }
  if (session.harness === "grok") {
    if (session.leader === undefined || session.rules === undefined) {
      throw new Error(
        `${sessionLabel(session)}: Grok needs a leader of its own and the rules of the kit`,
      );
    }
    // The model and the effort are in GROK_CONFIG: the options would change the user's defaults.
    return [
      ...(session.relay ?? []),
      ...["grok", "--leader", "--leader-socket", session.leader],
      ...[session.create ? "--session-id" : "--resume", session.conversation],
      ...MODE_ARGS.grok[session.mode],
      ...["--rules", session.rules],
      ...(session.trusted ? ["--trust"] : []),
    ];
  }
  if (session.harness === "vibe") {
    return [
      ...(session.relay ?? ["vibe"]),
      session.create ? "--session-id" : "--resume",
      session.conversation,
      ...MODE_ARGS.vibe[session.mode],
      ...modelArgs(session),
      "--workdir",
      session.cwd,
      ...(session.trusted ? ["--trust"] : []),
    ];
  }
  if (session.harness === "pi") {
    if (session.extension === undefined) {
      throw new Error(`${sessionLabel(session)}: Pi needs Coordination Kit's extension`);
    }
    // `--session-id` reopens the conversation in the working directory, or creates it. With `--fork`
    // it copies the conversation there under the same ID.
    return [
      "pi",
      ...(session.forkFrom === undefined ? [] : ["--fork", session.forkFrom]),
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
    return `runs without Remote Control, which ${settings.sources.remoteControl} turns on. To apply it, ${restart}`;
  }
  if (harness === "codex" && !remoteRequested) {
    return `is not connected to the Codex control socket. To connect it, ${restart}`;
  }
  const mode = harnessMode(settings, harness);
  const { mode: file } = settings.sources;
  const source = file === null ? "the default" : `which ${file} sets`;
  return requestedMode === mode
    ? null
    : `does not run in ${mode} mode, ${source}. To apply it, ${restart}`;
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
  "connected",
  "frontendCwd",
  "frontendPid",
  "frontendStartTime",
  "marker",
  "missingMarkers",
  "moveTo",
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
export function identity(socket: ControlSocket, argv: string[]): FrontendIdentity | null {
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
  if (binary === "grok") {
    const conversation = grokConversation(argv);
    const permission = optionValue(argv, "--permission-mode");
    return conversation === null
      ? null
      : {
          harness: "grok",
          conversation,
          remoteRequested: false,
          mode: requestedMode(permission === "bypassPermissions", permission === "auto"),
        };
  }
  if (binary === "vibe" || binary === "vibe-rs") {
    const conversation = vibeConversation(argv);
    if (conversation === null) {
      return null;
    }
    const approval = optionValue(argv, "--approval-policy");
    return {
      harness: "vibe",
      conversation,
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
          // Without a path to compare, any remote counts, so that no restart is advised.
          remoteRequested:
            typeof socket === "string"
              ? optionValue(argv, "--remote") === `unix://${socket}`
              : argv.includes("--remote"),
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
 * conversation, never by its directory, its title or its tmux session, which others can share.
 */
export function plan(
  sessionList: SessionList,
  { names, settings }: PlanOptions,
  panes: Pane[],
  processes: ProcessInfo[],
): Session[] {
  return names.map((name) =>
    planSession(sessionList.root, sessionEntry(sessionList, name), settings, panes, processes),
  );
}

/** Which panes and processes belong to the session ENTRY. */
function sessionMatcher(entry: SessionEntry) {
  const { conversation, cwd, harness, name } = entry;
  const lineage = conversationsOf(entry);
  const own = (candidate: string | null | undefined): boolean =>
    typeof candidate === "string" && lineage.has(candidate);
  const managed = (pane: Pane): boolean => managedPane(pane, name, harness, lineage);
  // Pi blanks its command line, so Coordination Kit proves the frontend of its current conversation. The
  // proof names the process, so it identifies a pane of the user's too, as a command line does.
  const needsProof = harness === "pi";
  const proof = needsProof && entry.frontend?.conversation === conversation ? entry.frontend : null;
  const proves = (frontend: ProcessInfo): boolean =>
    frontend.harness === harness &&
    proof?.pid === frontend.pid &&
    proof?.startTime === frontend.startTime;
  const proven = (frontend: ProcessInfo): boolean => proves(frontend) && proof?.cwd === cwd;
  const ownFrontend = (frontend: ProcessInfo): boolean =>
    frontend.harness === harness &&
    (own(frontend.conversation) || (proof !== null && proves(frontend)));
  return { managed, needsProof, own, ownFrontend, proof, proven, proves };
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
    (!needsProof || proven(frontend)) &&
    (harness !== "codex" || codexTitled()) &&
    (!pane.conversation || own(pane.conversation)) &&
    (!pane.name || pane.name === name) &&
    (!pane.harness || pane.harness === harness)
  );
}

/** Why a session whose process has no pane, as in a terminal of the user, is blocked. */
export const OUTSIDE_PANE = "The session runs outside a verified live pane";

/** Whether the Codex frontend of PANE, which opened the session, now shows another conversation. */
function showsOtherThread(
  entry: SessionEntry,
  { ownFrontend }: SessionMatcher,
  { frontends, title }: Pane,
): boolean {
  const [frontend] = frontends;
  return (
    entry.harness === "codex" &&
    frontends.length === 1 &&
    frontend !== undefined &&
    ownFrontend(frontend) &&
    frontend.threadTitleConfigured === true &&
    codexTitle(title) !== null &&
    ![...conversationsOf(entry)].some((conversation) => codexTitleMatches(title, conversation))
  );
}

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
  const { own } = matcher;
  const blocked = (reason: string) => ({ state: "blocked" as const, reason });
  // The frontend of this pane has exited, so the pane can launch the session again.
  const reusable = (exited: Pane): boolean =>
    exited.name === name && exited.harness === harness && own(exited.conversation);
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
    if (showsOtherThread(entry, matcher, pane)) {
      return blocked(
        "Its pane shows another conversation than the session's, as after /new in a new worktree. " +
          `To return to the session's own, run ${restartCommand(entry)}. The other one stays in Codex`,
      );
    }
    const [frontend] = pane.frontends;
    if (harness === "pi" && pane.frontends.length === 1 && frontend!.cwd !== cwd && owners.length) {
      return blocked(
        `The session runs in ${frontend!.cwd}, not in its working directory ${cwd}, where Pi would not ` +
          `find its conversation. Exit it, start Pi in ${cwd} and run ${joinCommand(entry)} there`,
      );
    }
    return blocked(
      harness === "pi"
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
  // A dead pane has nothing left to preserve, also with the session's conversation under an earlier
  // name.
  return { state: "dead" };
}

/** The only process that belongs to the session, whatever its pane shows; see Session.owner. */
function sessionOwner(
  harness: Harness,
  { managed, ownFrontend, proof }: SessionMatcher,
  panes: Pane[],
  processes: ProcessInfo[],
): Session["owner"] {
  // Without its proof, as at the trust question, the Pi in the session's own pane is still its
  // frontend.
  const piOwner = (found: ProcessInfo): boolean =>
    harness === "pi" &&
    found.harness === harness &&
    proof === null &&
    panes.some(
      (pane) => managed(pane) && pane.frontends.length === 1 && pane.frontends[0] === found,
    );
  const named = processes.filter((found) => ownFrontend(found) || piOwner(found));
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

/** The tmux session in which the workspace opens the windows of HARNESS. */
const harnessTmuxSession = (
  harness: Harness,
  { tmuxSessionSuffix }: Pick<SessionSettings, "tmuxSessionSuffix">,
): string => (tmuxSessionSuffix === null ? harness : `${harness}-${tmuxSessionSuffix}`);

function planSession(
  root: string,
  entry: SessionEntry,
  settings: SessionSettings,
  panes: Pane[],
  processes: ProcessInfo[],
): Session {
  const { address, conversation, cwd, harness, lead, name, title } = entry;
  const launchCwd = harness === "claude" && cwd !== root ? root : undefined;
  const ownTmuxSession = harnessTmuxSession(harness, settings);
  const matcher = sessionMatcher(entry);
  const { own, ownFrontend } = matcher;
  const candidates = panes.filter(
    (pane) => own(pane.conversation) || pane.frontends.some(ownFrontend),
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
    // The next start moves a window that is elsewhere, as after a move of the project.
    tmuxSession: pane?.tmuxSession ?? ownTmuxSession,
    ...(pane && pane.tmuxSession !== ownTmuxSession ? { moveTo: ownTmuxSession } : {}),
    // Remote Control is a Claude launch option. Codex attaches to the control socket instead.
    ...(harness === "claude" && settings.claude.remoteControl ? { remoteControl: true } : {}),
    mode: harnessMode(settings, harness),
    ...(harness === "grok" || harness === "vibe" ? { connected: entry.frontend !== null } : {}),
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
