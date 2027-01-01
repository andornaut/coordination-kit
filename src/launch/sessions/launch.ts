// Launch one session, or keep it when it is live, and send it its startup instructions.
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import { piMoved } from "../../adapters/pi/session.ts";
import { CALLER_VARIABLES, CONVERSATION_VARIABLES } from "../../adapters/shared/caller.ts";
import type { ControlSocket } from "../../adapters/shared/endpoints.ts";
import { recordAct } from "../../adapters/shared/kitAct.ts";
import { sessionArgs, type SessionIdentity, sessionLabel } from "../../core/address.ts";
import { shellWord } from "../../core/cli/command.ts";
import { errorMessage } from "../../core/errors.ts";
import { clearedCommand, moveProblem, writeLaunchSettings } from "../claude/launch.ts";
import { installCodexPaneHook, type PaneHook, setCodexThreadShort } from "../codex/pane.ts";
import type { Work } from "../coordination.ts";
import { grokLaunch } from "../grok/companion.ts";
import { owedInstructions, oweInstructions } from "../instructions/owedInstructions.ts";
import { startupInstructions } from "../instructions/startupInstructions.ts";
import {
  forgetInstructions,
  type MessageReason,
  sendStartupMessage,
} from "../instructions/startupMessage.ts";
import { CHANNEL_SERVER, namePrompt } from "../panes/prompt.ts";
import { missingTmuxServer } from "../panes/tmux.ts";
import { launchPiRoam } from "../pi/roam.ts";
import {
  type Problem,
  problem,
  type ProblemCode,
  ProblemError,
  startCommand,
} from "../problems.ts";
import type { Layout, Session, Sleep, StartupMessage, SystemPorts, Tmux } from "../types.ts";
import { relayArgs } from "../vibe/relay.ts";
import { nameLostFolder } from "../vibe/start.ts";
import { hookCommand, laterCli } from "../workspace.ts";
import { observeCurrent, type SessionContext } from "./context.ts";
import { groupingFor } from "./grouping.ts";
import { groupDirectory, isStopped, launchArgs, unappliedSetting } from "./plan.ts";
import { frontendFile, readPrivateJson, writePrivate } from "./privateFile.ts";

/**
 * Observe a launched session until it is live or its pane has ended or changed, for about two
 * seconds.
 */
async function observeStartup(
  launched: Session,
  observe: () => Session | undefined,
  wait: Sleep,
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

/**
 * The launch configuration of a Claude frontend's connector to the wake service, which holds its wakes
 * while the session is still outside its working directory. It serves the Claude session that
 * starts it. The other harnesses have none. With WRITE it replaces an earlier configuration.
 */
export function connectorConfig<S extends Pick<Session, "conversation" | "harness" | "launchCwd">>(
  { root, stateDir }: Pick<Layout, "root" | "stateDir">,
  ports: Pick<SystemPorts, "entry">,
  write: boolean,
  session: S,
): S & Pick<Session, "channelConfig"> {
  if (session.harness !== "claude") {
    return session;
  }
  const cli = laterCli(root, ports);
  // Its wakes would start a turn with the instructions and permissions of the launch directory.
  const { launchCwd } = session;
  const holds = launchCwd === undefined ? [] : [launchCwd, groupDirectory(launchCwd)];
  const path = frontendFile(stateDir, session.conversation, "mcp.json");
  const content = `${JSON.stringify(
    {
      mcpServers: {
        [CHANNEL_SERVER]: {
          command: process.execPath,
          args: [
            join(dirname(realpathSync(cli)), "connect.js"),
            root,
            ...holds.flatMap((directory) => ["--hold-in", directory]),
          ],
        },
      },
    },
    null,
    2,
  )}\n`;
  const written = (): boolean => {
    try {
      return readFileSync(path, "utf8") === content;
    } catch {
      return false;
    }
  };
  if (write && !written()) {
    writePrivate(path, content);
  }
  return { ...session, channelConfig: path };
}

function paneMarkers(session: Session) {
  return {
    "session-name": session.name,
    "session-harness": session.harness,
    "session-conversation": session.conversation,
    "session-marker": session.marker,
  };
}

export function markPane(session: Session, tmux: Tmux): void {
  for (const [key, value] of Object.entries(paneMarkers(session))) {
    tmux(["set-option", "-p", "-t", String(session.pane), `@${key}`, String(value)]);
  }
}

/**
 * Where `new-window` puts a window named `title` in an existing tmux session: before the first
 * window, in index order, whose name sorts after it, else after the last window. Existing
 * windows keep their places.
 */
function windowPlacement(tmux: Tmux, tmuxSession: string, title: string): string[] {
  const windows = tmux(["list-windows", "-t", tmuxSession, "-F", "#{window_id} #{window_name}"])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      // tmux prints a tab as `_` without a UTF-8 locale. A window ID has no space.
      const space = line.indexOf(" ");
      return { id: line.slice(0, space), window: line.slice(space + 1) };
    });
  const next = windows.find(({ window }) => window > title);
  const last = windows.at(-1);
  if (next) {
    return ["-b", "-t", next.id];
  }
  return last ? ["-a", "-t", last.id] : ["-t", `${tmuxSession}:`];
}

function prepareCodexPaneHook(
  hook: PaneHook,
  pane: string,
  tmux: Tmux,
  clear: boolean,
): string | undefined {
  try {
    if (clear) {
      setCodexThreadShort(tmux, pane, null);
    }
    installCodexPaneHook(tmux, pane, hook);
    return undefined;
  } catch (error) {
    // Keep the exact frontend even when an inherited or occupied hook prevents observation.
    try {
      setCodexThreadShort(tmux, pane, null);
    } catch {
      /* Report the original failure. */
    }
    return errorMessage(error);
  }
}

/** The shell command that a pane runs for SESSION. */
function launchCommand(session: Session, socket: ControlSocket, root: string): string {
  const control = typeof socket === "string" ? [`CODEX_CONTROL_SOCKET=${socket}`] : [];
  const launchEnv = [
    // The tmux server can have the environment of the session that started it.
    ...CALLER_VARIABLES.flatMap((name) => ["-u", name]),
    ...{
      claude: control,
      codex: control,
      grok: [
        `COORDINATION_KIT_WORKSPACE=${root}`,
        `${CONVERSATION_VARIABLES.grok}=${session.conversation}`,
        "GROK_DISABLE_AUTOUPDATER=1",
        "GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED=false",
      ],
      vibe: [
        `COORDINATION_KIT_WORKSPACE=${root}`,
        `${CONVERSATION_VARIABLES.vibe}=${session.conversation}`,
      ],
      pi: [`COORDINATION_KIT_WORKSPACE=${root}`],
      "pi-roam": [],
    }[session.harness],
  ];
  const launch = ["env", ...launchEnv, ...launchArgs(session, socket)].map(shellWord).join(" ");
  // The pane is marked before the launcher gets its ID, so that a start that is cut off leaves no
  // pane whose owner is unknown.
  const markers = Object.entries(paneMarkers(session)).map(
    ([key, value]) =>
      `tmux set-option -p -t "$TMUX_PANE" ${shellWord(`@${key}`)} ${shellWord(String(value))}`,
  );
  return [
    // A frontend that exits early, as at a trust or sign-in failure, leaves its pane for
    // inspection.
    'tmux set-option -p -t "$TMUX_PANE" remain-on-exit on',
    ...markers,
    `exec ${launch}`,
  ].join(" && ");
}

/** The names of the running tmux sessions. */
function tmuxSessionNames(tmux: Tmux): string[] {
  try {
    return tmux(["list-sessions", "-F", "#{session_name}"]).split("\n");
  } catch (error) {
    if (!missingTmuxServer(error)) {
      throw error;
    }
    return [];
  }
}

/** Move the window of SESSION to the workspace's own tmux session when it is in another one. */
function moveWindow(session: Session, tmux: Tmux): Session {
  const { moveTo, pane, title } = session;
  if (moveTo === undefined || !pane) {
    return session;
  }
  const move = (placement: string[]) => tmux(["move-window", "-d", "-s", pane, ...placement]);
  if (tmuxSessionNames(tmux).includes(moveTo)) {
    move(windowPlacement(tmux, moveTo, title));
  } else {
    // tmux makes no session without a window.
    const first = tmux(["new-session", "-d", "-P", "-F", "#{window_id}", "-s", moveTo]);
    try {
      move(["-a", "-t", first]);
    } finally {
      tmux(["kill-window", "-t", first]);
    }
  }
  return { ...session, tmuxSession: moveTo };
}

/** Run COMMAND in a new window of the session's tmux session, and return its pane. */
function openWindow(session: Session, tmux: Tmux, command: string): string {
  const { title, tmuxSession = "" } = session;
  const existing = tmuxSessionNames(tmux).includes(tmuxSession);
  return tmux([
    existing ? "new-window" : "new-session",
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
    ...(existing ? windowPlacement(tmux, tmuxSession, title) : ["-s", tmuxSession]),
    "-n",
    title,
    "-c",
    session.launchCwd ?? session.cwd,
    command,
  ]);
}

export function launchSession(
  planned: Session,
  socket: ControlSocket,
  tmux: Tmux,
  hook: PaneHook,
): Session {
  if (planned.state === "live") {
    const session = moveWindow(planned, tmux);
    if (session.missingMarkers) {
      markPane(session, tmux);
      tmux(["rename-window", "-t", String(session.pane), session.title]);
    }
    const hookReason =
      session.harness === "codex" && session.threadTitleConfigured && session.pane
        ? prepareCodexPaneHook(hook, session.pane, tmux, false)
        : undefined;
    return {
      ...session,
      ...(hookReason ? { hookReason } : {}),
      action: "kept",
    };
  }
  if (!isStopped(planned)) {
    throw new Error(`${sessionLabel(planned)}: ${planned.reason}`);
  }
  const session = moveWindow(planned, tmux);
  const command = launchCommand(session, socket, hook.root);
  let pane = String(session.pane);
  if (session.state === "dead") {
    // -k ends the idle shell that the session's frontend left in its pane.
    tmux([
      "respawn-pane",
      ...(session.shell ? ["-k"] : []),
      "-t",
      pane,
      "-c",
      session.launchCwd ?? session.cwd,
      command,
    ]);
    tmux(["rename-window", "-t", pane, session.title]);
  } else {
    pane = openWindow(session, tmux, command);
  }
  markPane({ ...session, pane }, tmux);
  const hookReason =
    session.harness === "codex" ? prepareCodexPaneHook(hook, pane, tmux, true) : undefined;
  tmux(["set-option", "-w", "-t", pane, "automatic-rename", "off"]);
  tmux(["set-option", "-w", "-t", pane, "allow-rename", "off"]);
  return {
    ...session,
    pane,
    ...(hookReason ? { hookReason } : {}),
    action: "started",
  };
}

const DIRECTORY_PROBLEMS: ProblemCode[] = [
  "working-directory-not-reached",
  "working-directory-unsupported",
  "claude-settings-invalid",
];

/**
 * The refusal of a launch for PROBLEMS. Its code is `pi-roam-unavailable` when every problem has
 * it, else a DIRECTORY_PROBLEMS code shared by every problem, if any.
 */
function launchRefusal(problems: Problem[]): ProblemError {
  return new ProblemError(
    // The report of start names the session.
    problems.map(({ message, subject }) => message.replace(`${subject}: `, "")).join("; "),
    problems.every(({ code }) => code === "pi-roam-unavailable")
      ? "pi-roam-unavailable"
      : DIRECTORY_PROBLEMS.find((code) => problems.every((entry) => entry.code === code)),
  );
}

/** What keeps SESSION from a launch, or from running as its settings say. */
export function sessionProblems(
  { ports, sessionList, settings, stateDir }: SessionContext,
  session: Session,
): Problem[] {
  const { cwd, launchCwd, state } = session;
  const label = sessionLabel(session);
  const problems: Problem[] = [];
  if (state === "blocked") {
    problems.push(problem(session.problemCode ?? "session-blocked", String(session.reason), label));
  }
  const unapplied = state === "live" ? unappliedSetting(settings, session) : null;
  if (unapplied !== null) {
    problems.push(problem("settings-not-applied", unapplied, label));
  }
  if (!existsSync(cwd)) {
    problems.push(problem("working-directory-missing", `working directory missing: ${cwd}`, label));
  }
  if (state !== "live") {
    try {
      connectorConfig({ root: sessionList.root, stateDir }, ports, false, session);
    } catch (error) {
      problems.push(problem("connector-invalid", errorMessage(error), label));
    }
    const found = launchCwd ? moveProblem(label, cwd, ports.env ?? process.env) : null;
    if (found) {
      problems.push(found);
    }
  }
  return problems;
}

const RECORD_CHANGED = "The session's record changed; retry";
/** The reason for a session that does not run. */
export const NOT_RUNNING = "The session does not run";

const notSent = (reason: string): StartupMessage => ({ id: "unknown", state: "not-sent", reason });

/**
 * Send the session NAME its startup instructions when it is live as its settings say. A failure is
 * the reason why they were not sent, so that it does not cost the report of the other sessions.
 */
export async function sendInstructions(
  context: SessionContext,
  name: string,
  work: Work,
  reason: MessageReason,
): Promise<StartupMessage> {
  try {
    return await sendVerified(context, name, work, reason);
  } catch (error) {
    return notSent(errorMessage(error));
  }
}

async function sendVerified(
  context: SessionContext,
  name: string,
  work: Work,
  reason: MessageReason,
): Promise<StartupMessage> {
  const { ports, sessionList } = context;
  const session = observeCurrent(context, name);
  if (!session) {
    return notSent(RECORD_CHANGED);
  }
  const instructions = startupInstructions(context, session, work);
  const problems = sessionProblems(context, session).map(({ message }) => message);
  if (session.state !== "live" || problems.length) {
    return notSent(problems.join("; ") || NOT_RUNNING);
  }
  return sendStartupMessage(ports, sessionList, session, instructions, reason);
}

/** Whether an attempt to send a session's instructions did not store them. */
const isUnsent = (startupMessage: StartupMessage | undefined): boolean =>
  startupMessage !== undefined && ["not-sent", "unverified"].includes(startupMessage.state);

/**
 * The problem of SESSION when its instructions were not stored. A repeat sends them once.
 */
export function unsentProblems(
  session: SessionIdentity,
  startupMessage: StartupMessage | undefined,
): Problem[] {
  if (!isUnsent(startupMessage)) {
    return [];
  }
  const reason = String(startupMessage?.reason);
  const rest =
    reason === NOT_RUNNING
      ? `the session does not run. Run ${startCommand(session)}, which sends them`
      : `${reason}. Run session instruct ${sessionArgs(session)}`;
  return [
    problem(
      "instructions-not-sent",
      `startup instructions not sent: ${rest}`,
      sessionLabel(session),
    ),
  ];
}

const INSTRUCTION_ATTEMPTS = 30;

/**
 * Send the session NAME, which just moved to its working directory, its startup instructions, and
 * retry for a bounded time while it cannot be verified. The message has a key, so a session that
 * has its instructions does not get them again.
 */
export async function instructMoved(
  context: SessionContext,
  name: string,
  work: Work,
  reason: MessageReason,
): Promise<StartupMessage> {
  let startupMessage: StartupMessage = { id: "unknown", state: "not-sent" };
  for (let attempt = 0; attempt < INSTRUCTION_ATTEMPTS; attempt++) {
    // eslint-disable-next-line no-await-in-loop
    startupMessage = await sendInstructions(context, name, work, reason);
    if (startupMessage.state !== "not-sent") {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await context.ports.sleep(1000);
  }
  return startupMessage;
}

interface LaunchRequest {
  create: boolean;
  /** Whether the conversation is new, also one of Codex, which exists before its launch. */
  fresh?: boolean;
  name: string;
  /** Whether the user agreed that Grok or Vibe trusts the working directory. */
  trusted?: boolean;
  /** Wait for the launched session, when that takes more than its process. */
  settle?: () => Promise<Session | undefined>;
}

/**
 * Wake the live SESSION for messages that came while it was stopped, whether or not its harness connects
 * to the wake service again. LAUNCHED is whether this command started it, which ended the turn of an
 * earlier wake, unless STARTUP-MESSAGE made a new one.
 */
async function wakeWaiting(
  { ports }: SessionContext,
  session: Session,
  launched: boolean,
  startupMessage: StartupMessage | undefined,
): Promise<void> {
  try {
    // The end of a pause wakes every session whose messages wait.
    if (!ports.coordination.wakesPaused()) {
      const again = launched && startupMessage?.wake !== "accepted";
      await ports.coordination.wakeSession(session, again);
    }
  } catch {
    // The session runs, and its messages still wait.
  }
}

/** Lines above the visible screen to search: tmux scrolls it when it writes "Pane is dead". */
const HISTORY_LINES = 50;

/** The last lines that a frontend left in PANE, as a sentence: a harness prints there why it ended. */
function lastWords(tmux: Tmux, pane: string): string {
  const lines = tmux(["capture-pane", "-p", "-J", "-S", `-${HISTORY_LINES}`, "-t", pane])
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("Pane is dead"));
  return lines.length
    ? `Its pane ends with: ${lines.slice(-3).join(" ").slice(-400).replace(/\.$/u, "")}. `
    : "";
}

const effortFile = (stateDir: string, conversation: string) =>
  frontendFile(stateDir, conversation, "effort.json");

/** Keep the EFFORT that `session start --effort` gave a Claude session for its later launches. */
export const keepEffort = (stateDir: string, conversation: string, effort: string): void =>
  writePrivate(effortFile(stateDir, conversation), `${JSON.stringify(effort)}\n`);

function chosenEffort(stateDir: string, conversation: string): string | null {
  const effort = readPrivateJson(effortFile(stateDir, conversation));
  return typeof effort === "string" ? effort : null;
}

/** Why SESSION is blocked when its launch left a dead pane, else null. */
export function endedAtLaunch(
  tmux: Tmux,
  session: SessionIdentity & { readonly pane: string },
): string | null {
  const { pane } = session;
  return tmux(["display-message", "-p", "-t", pane, "#{pane_dead}"]) === "1"
    ? endedReason(session, pane, lastWords(tmux, pane))
    : null;
}

/** Why a session that left PANE, if any, is blocked after a launch that it did not survive. */
const endedReason = (session: SessionIdentity, pane: string | undefined, said: string): string => {
  const read = pane ? "Read its pane, then run" : "Run";
  return `The session ended right after its launch. ${said}${read} ${startCommand(session)}`;
};

function planLaunch(context: SessionContext, name: string): Session {
  const current = observeCurrent(context, name);
  if (!current) {
    throw new Error(RECORD_CHANGED);
  }
  const planned = namePrompt(context.ports.tmux, current, true);
  const problems = sessionProblems(context, planned);
  if (problems.length) {
    throw launchRefusal(problems);
  }
  return planned;
}

/**
 * Keep the session NAME when it is live, else launch it, and CREATE its conversation or resume it.
 * The result is `live`, or `blocked` with a reason. A Claude session that starts in another
 * directory or registers with Remote Control gets its instructions later; see reachWorkingDirectory
 * in claude/start.ts.
 */
export async function launchPlanned(
  context: SessionContext,
  { create, fresh = create, name, settle, trusted = false }: LaunchRequest,
): Promise<Session> {
  const { ports, sessionList, settings, stateDir } = context;
  const { codexControlSocket, root } = sessionList;
  const { tmux } = ports;
  const planned = planLaunch(context, name);
  const { model } = settings[planned.harness];
  // Claude does not keep the effort with the conversation.
  const chosen = planned.harness === "claude" ? chosenEffort(stateDir, planned.conversation) : null;
  const effort = chosen ?? settings[planned.harness].effort;
  const asksEffort = effort !== undefined && (fresh || planned.harness === "claude");
  let target = planned;
  let work = owedInstructions(stateDir, planned.conversation);
  // Pi Roam creates a session running.
  const served = planned.harness === "pi-roam";
  if (planned.state !== "live" || (served && create)) {
    // Before the join, because a launch without it cannot be verified.
    const extension = planned.harness === "pi" ? ports.coordination.piExtension() : undefined;
    const forkFrom =
      planned.harness === "pi" && !create
        ? piMoved(ports.env ?? process.env, planned.conversation, planned.cwd)
        : null;
    const relay =
      planned.harness === "vibe"
        ? relayArgs(root, ports, ports.env ?? process.env, { ...planned, create })
        : undefined;
    const grok =
      planned.harness === "grok" ? grokLaunch(root, ports, planned, settings.grok) : undefined;
    // Also before the join, so that a configuration that cannot be written leaves the role as it
    // was.
    const configured = served
      ? planned
      : connectorConfig({ root, stateDir }, ports, true, {
          ...planned,
          ...(create ? { create } : {}),
          ...(fresh && model !== undefined ? { model } : {}),
          ...(asksEffort ? { effort } : {}),
          ...(extension ? { extension } : {}),
          ...(relay ? { relay } : {}),
          ...grok,
          ...(trusted ? { trusted } : {}),
          ...(forkFrom === null ? {} : { forkFrom }),
        });
    work = await ports.coordination.joinSession(planned);
    if (create) {
      // The harness can have lost a conversation with this ID that had them.
      forgetInstructions(stateDir, planned.conversation);
    }
    oweInstructions(stateDir, planned.conversation, work);
    // A regroup that was scheduled for the earlier frontend ended with it.
    rmSync(frontendFile(stateDir, planned.conversation, "regroup.json"), { force: true });
    if (!served) {
      target = writeLaunchSettings(
        { stateDir },
        configured,
        startupInstructions(context, planned, work).path,
        hookCommand(root, ports, clearedCommand(planned.conversation)),
        ports.env ?? process.env,
      );
    }
  }
  const result = served
    ? launchPiRoam(ports, settings, target, create)
    : launchSession(target, codexControlSocket, tmux, { cli: laterCli(root, ports), root });
  const launched = result.action === "started";
  const moving = launched && (target.launchCwd !== undefined || target.remoteControl === true);
  const observe = () => observeCurrent(context, name);
  const settled =
    launched && !moving
      ? await (settle?.() ?? observeStartup(result, observe, ports.sleep))
      : observe();
  const observed = settled && nameLostFolder(ports, settled);
  const live = observed?.state === "live";
  const grouped =
    live && observed.pane === result.pane && observed.harness === "codex"
      ? await groupingFor("codex").apply(context, observed)
      : undefined;
  const ended = launched && observed !== undefined && isStopped(observed);
  recordAct(stateDir, planned, ended ? "stopped" : "started");
  const reason = ended
    ? endedReason(planned, observed.pane, observed.pane ? lastWords(tmux, observed.pane) : "")
    : ((observed && namePrompt(tmux, observed, true).reason) ??
      "The session could not be verified after launch");
  const startupMessage = !work
    ? undefined
    : observed?.state === "blocked"
      ? notSent(reason)
      : moving
        ? notSent("The session was not ready in its working directory")
        : await sendInstructions(context, name, work, context.launchReason);
  if (live) {
    await wakeWaiting(context, planned, launched, startupMessage);
  }
  const reported: Session = {
    ...result,
    ...(grouped ? { group: grouped.group } : {}),
    // Only a launch schedules the regroup of a conversation that is not idle.
    ...(launched && grouped?.action === "skipped" ? { busy: true } : {}),
    ...(work && startupMessage ? { work, startupMessage } : {}),
    ...(live ? {} : { reason }),
    state: live ? "live" : "blocked",
  };
  if (ended && !observed.pane) {
    delete reported.pane;
  }
  return reported;
}
