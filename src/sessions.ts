import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { checkoutProblem, remoteOriginProblems, writeLaunchSettings } from "./claude-launch.ts";
import { installCodexPaneHook, setCodexThreadShort } from "./codex-pane.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./command-line.ts";
import {
  countCoordination,
  crewCheck,
  errorMessage,
  harnessExtension,
  IDENTITY_VARIABLES,
  joinCrew,
  readCoordinationStore,
  readCrewList,
  selectedCrews,
  selectedSessions,
  staleServerProblems,
} from "./coordination-cli.ts";
import { deliveryDiagnostics } from "./delivery-runner.ts";
import { installedMessaging } from "./installed-kits.ts";
import { owedInstructions, oweInstructions } from "./owed-instructions.ts";
import { CHANNEL_SERVER, namePrompt } from "./pane-prompt.ts";
import { launchPiRoam } from "./pi-roam.ts";
import { frontendFile, writePrivate } from "./private-file.ts";
import { type Problem, problem, type ProblemCode, restartCommand } from "./problems.ts";
import { printReport } from "./report.ts";
import {
  type GroupingContext,
  groupingContext,
  groupingFor,
  inspectGroup,
  readLastRegroup,
} from "./session-grouping.ts";
import { startupInstructions } from "./session-instructions.ts";
import { inspectPanes, missingTmuxServer, observeSessions } from "./session-observation.ts";
import {
  launchArgs,
  modeMatches,
  remoteMatches,
  reportedSession,
  verification,
} from "./session-plan.ts";
import { quote } from "./shell-quote.ts";
import { type MessageReason, sendStartupMessage } from "./startup-message.ts";
import type {
  CrewCheckReport,
  Layout,
  Orientation,
  Pane,
  Ports,
  ProcessInfo,
  Request,
  Session,
  Sleep,
  Tmux,
  Work,
} from "./types.ts";
import { wakeFilterArgs } from "./wake-filter.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

// flock --nonblock exits 1 when another descriptor holds the lock.
const FLOCK_CONFLICT = 1;

/** The error for a failed `flock`: contention, a missing flock, or another flock failure. */
export function lockFailure(path: string, error: unknown): Error {
  const { code, status, stderr } = error as NodeJS.ErrnoException & {
    status?: number | null;
    stderr?: Buffer | string;
  };
  if (status === FLOCK_CONFLICT) {
    return new Error(`Resume lock unavailable: another Workspace Kit command holds ${path}`);
  }
  if (code === "ENOENT") {
    return new Error("Resume lock failed: flock is not installed or not on PATH");
  }
  const detail = String(stderr ?? "").trim() || errorMessage(error);
  return new Error(`Resume lock failed: flock could not lock ${path}: ${detail}`);
}

export async function resumeLock<T>(
  path: string,
  action: () => T | Promise<T>,
  waitSeconds = 0,
): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, "a", 0o600);
  try {
    // flock's duplicated descriptor shares this open-file description until close/exit.
    try {
      execFileSync(
        "flock",
        [...(waitSeconds ? ["--wait", String(waitSeconds)] : ["--nonblock"]), "3"],
        {
          stdio: ["ignore", "pipe", "pipe", fd],
        },
      );
    } catch (error) {
      throw lockFailure(path, error);
    }
    return await action();
  } finally {
    closeSync(fd);
  }
}

// Launch readback is bounded to eight local checks after the first snapshot.
// No native requests or writes occur while waiting for the launched pane.
async function observeStartup(
  launched: Session,
  observe: () => Session | undefined,
  wait: Sleep = delay,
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
 * The launch configuration of a Claude frontend's wake server, `coordination-kit wake serve`, behind
 * the wake filter when the session launches outside its checkout. It serves the Claude session that
 * starts it. The other harnesses have none. With WRITE it replaces an earlier configuration.
 */
export function wakeServer<S extends Pick<Session, "conversation" | "harness" | "launchCwd">>(
  { root, stateDir }: Pick<Layout, "root" | "stateDir">,
  write: boolean,
  session: S,
): S & Pick<Session, "channelConfig"> {
  if (session.harness !== "claude") {
    return session;
  }
  const messaging = installedMessaging(root);
  if (messaging.cli === undefined) {
    throw new Error(messaging.reason);
  }
  const serve = [messaging.cli, "--root", root, "wake", "serve"];
  const path = frontendFile(stateDir, session.conversation, "mcp.json");
  const content = `${JSON.stringify(
    {
      mcpServers: {
        [CHANNEL_SERVER]: {
          command: process.execPath,
          args: session.launchCwd
            ? wakeFilterArgs(root, session.launchCwd, [process.execPath, ...serve])
            : serve,
        },
      },
    },
    null,
    2,
  )}\n`;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid?.())) {
    throw new Error("The wake server configuration is not an owned regular file");
  }
  if (write && !(stat && readFileSync(path, "utf8") === content)) {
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
 * Where `new-window` puts a window named `name` in an existing tmux session: before the first
 * window, in index order, whose name sorts after it, else after the last window. Existing
 * windows keep their places.
 */
export function windowPlacement(tmux: Tmux, tmuxSession: string, name: string): string[] {
  const windows = tmux(["list-windows", "-t", tmuxSession, "-F", "#{window_id}\t#{window_name}"])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));
  const next = windows.find(([, other = ""]) => other > name);
  const last = windows.at(-1);
  if (next?.[0]) {
    return ["-b", "-t", next[0]];
  }
  return last?.[0] ? ["-a", "-t", last[0]] : ["-t", `${tmuxSession}:`];
}

function prepareCodexPaneHook(
  root: string,
  pane: string,
  tmux: Tmux,
  clear: boolean,
): string | undefined {
  try {
    if (clear) {
      setCodexThreadShort(tmux, pane, null);
    }
    installCodexPaneHook(tmux, pane, root);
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

export function launchSession(
  session: Session,
  socket: string | null,
  tmux: Tmux,
  root: string,
): Session {
  if (session.state === "live") {
    if (session.missingMarkers) {
      markPane(session, tmux);
    }
    const hookReason =
      session.harness === "codex" && session.threadTitleConfigured && session.pane
        ? prepareCodexPaneHook(root, session.pane, tmux, false)
        : undefined;
    return {
      ...session,
      ...(hookReason ? { hookReason } : {}),
      action: session.missingMarkers ? "markers-repaired" : "preserved",
    };
  }
  if (session.state !== "missing" && session.state !== "dead") {
    throw new Error(`${session.name}: ${session.reason}`);
  }
  // Quote every token, including the working directory and exact native ID.
  const launchEnv = [
    // The tmux server can have the environment of the session that started it.
    ...IDENTITY_VARIABLES.flatMap((name) => ["-u", name]),
    ...{
      claude: [`CODEX_CONTROL_SOCKET=${socket}`],
      codex: [`CODEX_CONTROL_SOCKET=${socket}`],
      mistral: [`COORDINATION_KIT_ROOT=${root}`, `WORKSPACE_KIT_MISTRAL_CREW=${session.crew}`],
      pi: [`COORDINATION_KIT_ROOT=${root}`],
      "pi-roam": [],
    }[session.harness],
  ];
  const launch = ["env", ...launchEnv, ...launchArgs(session, socket)].map(quote).join(" ");
  // Preserve early trust/authentication exits for inspection without answering dialogs.
  // Vibe's session_start hook may run before the launcher gets its pane ID. Mark its scope
  // in the pane shell before exec so the native hook can verify the actual owner.
  const beforeLaunch =
    session.harness === "mistral"
      ? Object.entries(paneMarkers(session)).map(
          ([key, value]) =>
            `tmux set-option -p -t "$TMUX_PANE" ${quote(`@${key}`)} ${quote(value)}`,
        )
      : [];
  const command = [
    'tmux set-option -p -t "$TMUX_PANE" remain-on-exit on',
    ...beforeLaunch,
    `exec ${launch}`,
  ].join(" && ");
  let pane = String(session.pane);
  if (session.state === "dead") {
    // -k replaces only an idle shell left in an exact session.
    tmux([
      "respawn-pane",
      ...(session.shell ? ["-k"] : []),
      "-t",
      pane,
      "-c",
      session.launchCwd ?? session.cwd,
      command,
    ]);
    tmux(["rename-window", "-t", pane, session.name]);
  } else {
    let tmuxSessions: string[];
    try {
      tmuxSessions = tmux(["list-sessions", "-F", "#{session_name}"]).split("\n");
    } catch (error) {
      if (!missingTmuxServer(error)) {
        throw error;
      }
      tmuxSessions = [];
    }
    const { name, tmuxSession = "" } = session;
    const existing = tmuxSessions.includes(tmuxSession);
    pane = tmux([
      existing ? "new-window" : "new-session",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      ...(existing ? windowPlacement(tmux, tmuxSession, name) : ["-s", tmuxSession]),
      "-n",
      name,
      "-c",
      session.launchCwd ?? session.cwd,
      command,
    ]);
  }
  markPane({ ...session, pane }, tmux);
  const hookReason =
    session.harness === "codex" ? prepareCodexPaneHook(root, pane, tmux, true) : undefined;
  tmux(["set-option", "-w", "-t", pane, "automatic-rename", "off"]);
  tmux(["set-option", "-w", "-t", pane, "allow-rename", "off"]);
  return {
    ...session,
    pane,
    ...(hookReason ? { hookReason } : {}),
    action: "launch-requested",
  };
}

/**
 * Run a parsed `status` or `instructions`. Both print one report and exit 0, except that
 * `instructions --send` exits 1 when it reports an orientation as not-sent or unavailable.
 */
export async function runSessionCommand(ports: Ports, request: Request): Promise<number> {
  const { command } = request;
  if (command !== "status" && command !== "instructions") {
    throw new Error(`Run workspace-kit ${command} through its own entry point`);
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  const settings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
  const context = groupingContext(ports, settings, readCrewList(ports, root));
  const report =
    command === "status"
      ? await statusReport(context, request)
      : instructionsReport(context, request);
  printReport(ports, request, report);
  const unsent = report.sessions.some(({ orientation }) => isUnsent(orientation));
  return request.send && unsent ? EXIT_PROBLEMS : EXIT_OK;
}

/** Whether an attempt to send a session's instructions did not store them. */
export const isUnsent = (orientation: Orientation | undefined): boolean =>
  orientation !== undefined && ["not-sent", "unavailable"].includes(orientation.state);

export const unsentProblem = (name: string, orientation: Orientation | undefined): Problem =>
  problem(
    "instructions-not-sent",
    `${name}: startup instructions not sent: ${String(orientation?.reason)}. ` +
      `Run workspace-kit instructions --send ${name}`,
    name,
  );

const CHECKOUT_PROBLEMS: ProblemCode[] = [
  "checkout-not-reached",
  "checkout-path-unsupported",
  "checkout-settings-invalid",
];

/** A refused launch whose problems share a code that `start` reports instead of session-blocked. */
export class LaunchRefused extends Error {
  readonly problemCode: ProblemCode | undefined;
  constructor(problems: Problem[]) {
    // The report of start names the session.
    super(problems.map(({ message, subject }) => message.replace(`${subject}: `, "")).join("; "));
    this.problemCode = CHECKOUT_PROBLEMS.find((code) =>
      problems.every((entry) => entry.code === code),
    );
  }
}

/** A problem for each of SESSIONS whose group is not verified. */
export function unverifiedGroupProblems(
  sessions: Pick<Session, "group" | "name" | "regroup">[],
): Problem[] {
  return sessions
    .filter(({ group }) => group?.state === "unverified")
    .map(({ group, name, regroup }) =>
      problem(
        "group-unverified",
        `${name}: the session's group in its app is not verified: ${String(group?.reason)}. ${
          regroup?.action === "scheduled"
            ? "A regroup is scheduled for when the session is idle"
            : `Run workspace-kit regroup ${name}`
        }`,
        name,
      ),
    );
}

/** What keeps SESSION from a launch, or from running as its settings say. */
function sessionProblems(
  { crewList, ports, settings, stateDir }: GroupingContext,
  session: Session,
): Problem[] {
  const { cwd, launchCwd, mode, name, state } = session;
  const problems: Problem[] = [];
  if (state === "blocked") {
    problems.push(
      problem(session.problemCode ?? "session-blocked", `${name}: ${session.reason}`, name),
    );
  }
  if (state === "live" && !remoteMatches(settings, session)) {
    problems.push(
      problem(
        "remote-configuration-mismatch",
        `${name}: live frontend lacks matching remote configuration. To apply it, ${restartCommand(name)}`,
        name,
      ),
    );
  }
  if (state === "live" && !modeMatches(settings, session)) {
    problems.push(
      problem(
        "mode-mismatch",
        `${name}: live frontend does not run in the configured ${mode} mode. To apply it, ${restartCommand(name)}`,
        name,
      ),
    );
  }
  if (!existsSync(cwd)) {
    problems.push(
      problem("working-directory-missing", `${name}: working directory missing: ${cwd}`, name),
    );
  }
  if (state !== "live") {
    try {
      wakeServer({ root: crewList.root, stateDir }, false, session);
    } catch (error) {
      problems.push(problem("wake-server-invalid", errorMessage(error), name));
    }
    const found = launchCwd ? checkoutProblem(name, cwd, ports.env ?? process.env) : null;
    if (found) {
      problems.push(found);
    }
  }
  return problems;
}

/** The session NAME observed with a crew list read now, or undefined when its record changed. */
export function observeCurrent(
  { current, ports, settings }: GroupingContext,
  name: string,
): Session | undefined {
  const crewList = current(name);
  return crewList ? observeSessions(crewList, settings, ports, [name])[0] : undefined;
}

const RECORD_CHANGED = "The session's record in Coordination Kit changed; retry";

/** Send the session NAME its startup instructions when it is live as its settings say. */
function sendInstructions(
  context: GroupingContext,
  name: string,
  work: Work,
  reason: MessageReason,
): Orientation {
  const { crewList, ports } = context;
  const session = observeCurrent(context, name);
  if (!session) {
    return { id: "unknown", state: "not-sent", reason: RECORD_CHANGED };
  }
  const instructions = startupInstructions(crewList, session, work);
  const problems = sessionProblems(context, session).map(({ message }) => message);
  if (session.state !== "live" || problems.length) {
    return {
      id: "unknown",
      state: "not-sent",
      reason: problems.join("; ") || "The session is not live",
    };
  }
  return sendStartupMessage(ports, crewList, session, instructions, reason);
}

const INSTRUCTION_ATTEMPTS = 30;

/**
 * Send the session NAME, which just moved to its checkout, its startup instructions, and retry for a
 * bounded time while it cannot be verified. The message has a key, so a session that has its
 * instructions does not get them again.
 */
export async function instructMoved(
  context: GroupingContext,
  name: string,
  work: Work,
  reason: MessageReason,
): Promise<Orientation> {
  let orientation: Orientation = { id: "unknown", state: "not-sent" };
  for (let attempt = 0; attempt < INSTRUCTION_ATTEMPTS; attempt++) {
    try {
      orientation = sendInstructions(context, name, work, reason);
    } catch (error) {
      orientation = { ...orientation, reason: errorMessage(error) };
    }
    if (orientation.state !== "not-sent") {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await context.ports.sleep(1000);
  }
  return orientation;
}

/** The items of session NAME in a crew check, which must precede the session's start. */
export function workOf({ sessions }: Pick<CrewCheckReport, "sessions">, name: string): Work {
  const { items = [], lost = [] } = sessions.find((session) => session.name === name) ?? {};
  return { items, lost };
}

interface LaunchRequest {
  create: boolean;
  name: string;
  /** Wait for the launched session, when that takes more than its process. */
  settle?: () => Promise<Session | undefined>;
}

/**
 * Keep the session NAME when it is live, else launch it, and CREATE its conversation or resume it. A
 * Claude session that starts in another directory or registers with Remote Control gets its
 * instructions later; see reachCheckout.
 */
export async function launchPlanned(
  context: GroupingContext,
  { create, name, settle }: LaunchRequest,
): Promise<Session> {
  const { crewList, ports, settings, stateDir } = context;
  const { codexControlSocket, root } = crewList;
  const { tmux } = ports;
  const current = observeCurrent(context, name);
  if (!current) {
    throw new Error(RECORD_CHANGED);
  }
  const planned = namePrompt(tmux, current);
  const problems = sessionProblems(context, planned);
  if (problems.length) {
    throw new LaunchRefused(problems);
  }
  let target = planned;
  let work = owedInstructions(stateDir, planned.conversation);
  // Pi Roam creates a session running.
  const served = planned.harness === "pi-roam";
  if (planned.state !== "live" || (served && create)) {
    // Before the join, because a launch without it cannot be verified.
    const extension = planned.harness === "pi" ? harnessExtension(ports, root, "pi") : undefined;
    work = joinCrew(ports, root, planned);
    oweInstructions(stateDir, planned.conversation, work);
    // A regroup that was scheduled for the earlier frontend ended with it.
    rmSync(frontendFile(stateDir, planned.conversation, "regroup.json"), { force: true });
    if (!served) {
      target = writeLaunchSettings(
        { stateDir },
        wakeServer({ root, stateDir }, true, {
          ...planned,
          ...(create ? { create } : {}),
          ...(extension ? { extension } : {}),
        }),
        startupInstructions(crewList, planned, work).path,
        ports.env ?? process.env,
      );
    }
  }
  const result = served
    ? launchPiRoam(ports, crewList, settings, target, create)
    : launchSession(target, codexControlSocket, tmux, root);
  const launched = result.action === "launch-requested";
  const moving = launched && (target.launchCwd !== undefined || target.remoteControl === true);
  const observe = () => observeCurrent(context, name);
  const observed =
    launched && !moving
      ? await (settle?.() ?? observeStartup(result, observe, ports.startupWait))
      : observe();
  const grouping: Pick<Session, "groupingStatus" | "groupingReason"> = {};
  if (
    observed?.state === "live" &&
    observed.pane === result.pane &&
    observed.harness === "codex" &&
    codexControlSocket
  ) {
    const grouped = await groupingFor("codex").apply(context, observed);
    const statuses = {
      regrouped: "set",
      unchanged: "unchanged",
      skipped: "deferred",
      scheduled: "deferred",
      failed: "failed",
    } as const;
    grouping.groupingStatus = statuses[grouped.action];
    if (grouped.action === "failed") {
      grouping.groupingReason = String(grouped.reason);
    }
  }
  return {
    ...result,
    ...grouping,
    ...(work
      ? {
          work,
          orientation: moving
            ? {
                id: "unknown",
                state: "not-sent",
                reason: "The session was not ready in its checkout",
              }
            : sendInstructions(context, name, work, "start"),
        }
      : {}),
    ...(observed?.state === "live"
      ? {}
      : {
          reason:
            (observed && namePrompt(tmux, observed).reason) ??
            "The session could not be verified after launch",
        }),
    observedState: observed?.state ?? "unverified",
  };
}

const reportHead = ({ crewList }: GroupingContext) => ({
  revision: crewList.revision,
  verification,
  codexControlSocket: crewList.codexControlSocket,
});

/** Write the startup instructions of the selected sessions, and send them with --send. */
function instructionsReport(context: GroupingContext, request: Request) {
  const { crewList, ports, settings, stateDir } = context;
  const observed = observeSessions(
    crewList,
    settings,
    ports,
    selectedSessions(crewList, request),
  ).map((session) => namePrompt(ports.tmux, session));
  const crews = [...new Set(observed.map(({ crew }) => crew))];
  const check: Pick<CrewCheckReport, "sessions"> = crews.length
    ? crewCheck(ports, crewList.root, crews)
    : { sessions: [] };
  const problems = observed.flatMap((session) => sessionProblems(context, session));
  const sessions = observed.map((session): Session => {
    const work = owedInstructions(stateDir, session.conversation) ?? workOf(check, session.name);
    return {
      ...reportedSession(session),
      instructions: startupInstructions(crewList, session, work),
      ...(request.send
        ? { orientation: sendInstructions(context, session.name, work, "request") }
        : {}),
    };
  });
  return { schema: 4, ...reportHead(context), sessions, problems, warnings: [] };
}

/**
 * Report the selected sessions with their groups, Coordination Kit's identity checks, the wake pause,
 * the questions and unread messages of each crew, and the Delivery Kit runner.
 */
async function statusReport(context: GroupingContext, request: Request) {
  const { crewList, ports, settings, stateDir } = context;
  const { root } = crewList;
  const names = selectedSessions(crewList, request);
  const crews = selectedCrews(crewList, request).map(({ address }) => address);
  // A failed tmux inspection blocks every session, whose pane and state are then unknown.
  let failure: string | undefined;
  const panes = (all: ProcessInfo[]): Pane[] => {
    try {
      return (ports.panes ?? inspectPanes)(all);
    } catch (error) {
      failure = errorMessage(error);
      return [];
    }
  };
  const observed = observeSessions(crewList, settings, { ...ports, panes }, names);
  const sessions = await Promise.all(
    observed.map(async (found): Promise<Session> => {
      const session: Session =
        failure === undefined
          ? namePrompt(ports.tmux, found)
          : { ...found, state: "blocked", reason: failure };
      const regroup = readLastRegroup(stateDir, session.conversation);
      return {
        ...session,
        group: await inspectGroup(context, session),
        ...(regroup ? { regroup } : {}),
      };
    }),
  );
  const problems: Problem[] = [
    ...sessions
      .flatMap((session) => sessionProblems(context, session))
      .map((found) =>
        failure !== undefined && found.code === "session-blocked"
          ? { ...found, code: "tmux-unavailable" }
          : found,
      ),
    ...unverifiedGroupProblems(sessions),
    ...remoteOriginProblems(
      settings,
      root,
      sessions
        .filter(({ harness }) => harness === "claude")
        .map(({ cwd, launchCwd }) => launchCwd ?? cwd),
    ),
  ];
  const warnings: Problem[] = [];
  let complete = failure === undefined;
  let check: CrewCheckReport | null = null;
  try {
    // Without a crew the command would check them all.
    if (crews.length) {
      check = crewCheck(ports, root, crews);
      problems.push(...check.problems);
      warnings.push(...check.warnings);
    }
  } catch (error) {
    complete = false;
    problems.push(problem("crew-check-unavailable", errorMessage(error)));
  }
  // One `coordination-kit status` gives the store and the wake pause.
  const store = readCoordinationStore(ports, root);
  let paused = store.paused;
  let pauseFailure = `coordination-kit status did not report the wake pause: ${String(store.reason)}`;
  if (ports.wakePaused) {
    try {
      paused = ports.wakePaused();
    } catch (error) {
      paused = null;
      pauseFailure = errorMessage(error);
    }
  }
  if (paused === null) {
    complete = false;
    problems.push(problem("wakes-unavailable", pauseFailure));
  }
  const coordination = countCoordination(crews, store);
  if (coordination.status === "unavailable") {
    complete = false;
    problems.push(
      problem(
        "coordination-unavailable",
        `coordination-kit status unavailable: ${String(coordination.reason)}`,
      ),
    );
  }
  const delivery = deliveryDiagnostics(ports, root);
  if (delivery.runner.status === "unavailable") {
    complete = false;
    problems.push(
      problem(
        "delivery-unavailable",
        `delivery-kit status unavailable: ${String(delivery.runner.reason)}`,
      ),
    );
  }
  problems.push(...staleServerProblems(crewList, store, names));
  return {
    schema: 3,
    complete,
    ...reportHead(context),
    crewCheck: check,
    wakes: { paused },
    coordination,
    delivery: { managed: settings.deliveryManaged, ...delivery },
    sessions: sessions.map((session) => reportedSession(session)),
    problems,
    warnings,
  };
}
