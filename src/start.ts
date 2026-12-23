// `workspace-kit start`: resume the sessions of the selected crews, and with --harness also create the
// missing ones. A start of the whole workspace also starts a managed Delivery Kit runner. Paused wakes
// resume once every started session and the runner are verified.
import { randomUUID } from "node:crypto";

import { arriveIn, establishClaude, moveSession, openPane } from "./claude-grouping.ts";
import { FrontendExited, type PanePorts, StepFailed } from "./claude-pane.ts";
import { codexTrust, startCodexServer, startCodexThread } from "./codex-thread.ts";
import { codexThreadName } from "./codex-thread-name.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./command-line.ts";
import {
  codexSocket,
  crewCheck,
  crewEntry,
  joinCrew,
  launchDecision,
  namedCrews,
  readCrewList,
  selectedSessions,
  sessionEntry,
  workspaceLayout,
} from "./coordination-cli.ts";
import {
  assertNotifyAddresses,
  currentRunnerPid,
  runnerEnv,
  type RunnerResult,
  type RunnerStatus,
  runnerStatus,
  startRunner,
  workspaceDk,
} from "./delivery-runner.ts";
import { groupName } from "./group-name.ts";
import { blockedProblems, type LifecycleReport, printLifecycle } from "./lifecycle-report.ts";
import { owedInstructions } from "./owed-instructions.ts";
import { classifyPane, PROMPT_REASONS, showsDialog, trustSelection } from "./pane-prompt.ts";
import { piRoam, startPiRoam } from "./pi-roam.ts";
import { settlePi } from "./pi-start.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import { pruneConversations } from "./prune.ts";
import { type SessionContext, sessionContext } from "./session-context.ts";
import {
  CODEX_NOT_IDLE,
  detachedOutput,
  recordRegroup,
  scheduleRegroup,
} from "./session-grouping.ts";
import { instructMoved, launchPlanned, LaunchRefused, sendInstructions } from "./session-launch.ts";
import { observeSessions } from "./session-observation.ts";
import { modeMatches, remoteMatches } from "./session-plan.ts";
import { isUnsent, unsentProblem, unverifiedGroupProblems, workOf } from "./sessions.ts";
import { crewChanged, type MessageReason } from "./startup-message.ts";
import { DirectoryNotTrusted, terminalQuestion, Trust } from "./trust.ts";
import type {
  CrewCheckReport,
  CrewList,
  DkPort,
  Env,
  Group,
  Harness,
  Json,
  LastRegroup,
  NameStatus,
  Ports,
  Regrouped,
  Request,
  RoamRequest,
  Session,
  SessionSettings,
  WakeControl,
  Work,
  WorkspaceSettings,
} from "./types.ts";
import { errorMessage } from "./values.ts";
import { withWorkspaceLifecycle, workspaceWakeControl } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

function runnerRunning(status: RunnerStatus): boolean {
  return status.runnerLockHeld || status.loopLockHeld;
}

function verifyStarted(status: RunnerStatus, expectedPid: number | undefined): string[] {
  const problems = [];
  if (!status.running) {
    problems.push("runner is not running");
  }
  if (!status.runnerLockHeld) {
    problems.push("runner lock is not held");
  }
  if (!status.loopLockHeld) {
    problems.push("loop lock is not held");
  }
  if (status.identityStatus !== "current") {
    problems.push("runner identity is not current");
  }
  if (status.identity?.pid !== expectedPid) {
    problems.push("runner PID differs from the startup receipt");
  }
  return problems;
}

/** The problem code that ERROR has of its own. */
const problemCodeOf = (error: unknown): ProblemCode | undefined =>
  error instanceof DirectoryNotTrusted || error instanceof LaunchRefused
    ? error.problemCode
    : undefined;

/** The outcome of an answered channels prompt. */
const CONFIRMED = "channel prompt confirmed";

interface PromptItem {
  name: string;
  pane: string;
  /** Answer the directory-trust prompt, or throw why not. Without it, the prompt blocks the session. */
  answerTrust?: () => Promise<void>;
  confirmed?: boolean;
  done?: boolean;
  blocked?: string;
  problemCode?: ProblemCode | undefined;
}

async function promptStep(ports: PanePorts, item: PromptItem): Promise<PromptItem> {
  let text;
  try {
    text = ports.tmux(["capture-pane", "-p", "-t", item.pane]);
  } catch {
    return { ...item, done: true, blocked: "Launched pane is unavailable" };
  }
  const kind = classifyPane(text);
  if (item.confirmed) {
    return kind === "channels" ? item : { ...item, done: true };
  }
  if (kind === "channels") {
    ports.tmux(["send-keys", "-t", item.pane, "Enter"]);
    return { ...item, confirmed: true };
  }
  if (kind === "trust" && item.answerTrust) {
    try {
      await item.answerTrust();
      return item;
    } catch (error) {
      const problemCode = problemCodeOf(error);
      return { ...item, done: true, blocked: errorMessage(error), problemCode };
    }
  }
  return kind === "none" ? item : { ...item, done: true, blocked: PROMPT_REASONS[kind] };
}

export async function confirmChannelPrompts(
  ports: PanePorts,
  timeoutMs: number,
  items: PromptItem[],
): Promise<PromptItem[]> {
  let deadline = ports.now() + timeoutMs;
  let pending = items.map((item) => ({ ...item }));
  const finished = [];
  while (pending.length) {
    const before = ports.now();
    const steps: PromptItem[] = [];
    for (const item of pending) {
      // eslint-disable-next-line no-await-in-loop
      steps.push(await promptStep(ports, item));
    }
    // The time that the user takes to answer does not count.
    deadline += ports.now() - before;
    pending = steps;
    finished.push(...pending.filter((item) => item.done));
    pending = pending.filter((item) => !item.done);
    if (!pending.length) {
      break;
    }
    if (ports.now() >= deadline) {
      for (const item of pending) {
        finished.push({
          ...item,
          blocked: item.confirmed
            ? "Channel prompt still shown after confirmation"
            : "Channel prompt not observed before the timeout",
        });
      }
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(1000);
  }
  return finished;
}

interface SessionResult extends Pick<
  Session,
  | "action"
  | "crew"
  | "group"
  | "groupingReason"
  | "groupingStatus"
  | "harness"
  | "hookReason"
  | "launchCwd"
  | "name"
  | "orientation"
  | "pane"
  | "problemCode"
  | "reason"
  | "regroup"
  | "work"
> {
  state: string;
  /** Whether start created the conversation. */
  created: boolean;
  /** A turn kept the session from being regrouped. */
  busy?: true;
  /** The outcome of the channels prompt. Only a session that has it can be typed in. */
  prompt?: string;
  /** The Codex thread name outcome, `failed` with `nameReason`. */
  nameStatus?: NameStatus | "failed";
  nameReason?: string;
}

/**
 * Name a Codex session's thread. A failure never blocks the launch: it is reported in the session's
 * result and as a problem.
 */
async function nameThread(
  { crewList, ports }: SessionContext,
  { conversation, harness, name }: Session,
): Promise<Pick<SessionResult, "nameStatus" | "nameReason">> {
  if (harness !== "codex") {
    return {};
  }
  try {
    const socket = codexSocket(crewList);
    return {
      nameStatus: await (ports.codexThreadName ?? codexThreadName)(socket, conversation, name),
    };
  } catch (error) {
    return { nameStatus: "failed", nameReason: errorMessage(error) };
  }
}

/**
 * The running Claude session NAME that an earlier start did not finish: it waits at the channels or a
 * trust dialog, is not in its checkout, or did not get its instructions. It goes on from there like a
 * launched one.
 */
function unfinished(
  { crewList, observe, ports, stateDir }: SessionContext,
  work: Work,
  name: string,
): Partial<SessionResult> | null {
  const { conversation, cwd, harness } = sessionEntry(crewList, name);
  const session = harness === "claude" ? observe(name) : undefined;
  // Only a session whose frontend is verified has a directory.
  if (!session?.pane || session.frontendCwd === undefined) {
    return null;
  }
  const { launchCwd, pane } = session;
  const text = ports.tmux(["capture-pane", "-p", "-J", "-t", pane]);
  const kind = classifyPane(text);
  const launching = kind === "channels" || trustSelection(text, launchCwd ?? cwd) !== null;
  const stranded =
    session.frontendCwd !== cwd && (kind === "none" || trustSelection(text, cwd) !== null);
  const owed = owedInstructions(stateDir, conversation);
  return launching || stranded || (owed && !showsDialog(text))
    ? {
        state: "live",
        action: "continued",
        pane,
        work: owed ?? work,
        ...(launchCwd ? { launchCwd } : {}),
        ...(launching ? {} : { prompt: CONFIRMED }),
      }
    : null;
}

/**
 * Launch the session NAME, or keep it when it is live. CHECK is the crew check before the launch, and
 * FRESH is whether start added the session.
 */
async function startSession(
  context: SessionContext,
  check: CrewCheckReport,
  name: string,
  fresh: boolean,
  trust: Trust,
): Promise<SessionResult> {
  const entry = sessionEntry(context.crewList, name);
  const { crew, harness } = entry;
  const label = { name, crew, harness, created: false };
  const decision = launchDecision(
    check.sessions.find((session) => session.name === name),
    entry,
    fresh,
  );
  if ("reason" in decision) {
    return { ...label, state: "blocked", reason: decision.reason };
  }
  const { create } = decision;
  let session: Session;
  try {
    const found = unfinished(context, workOf(check, name), name);
    if (found) {
      return { ...label, created: create, state: "live", ...found };
    }
    if (harness === "codex" && ["dead", "missing"].includes(context.observe(name)?.state ?? "")) {
      await trustCodex(context.ports, context.crewList, crew, trust);
    }
    if (harness === "pi") {
      await settlePi(context, name, trust, true);
    }
    session = await launchPlanned(context, {
      create,
      name,
      ...(harness === "pi" ? { settle: () => settlePi(context, name, trust) } : {}),
    });
  } catch (error) {
    const problemCode = problemCodeOf(error);
    return {
      ...label,
      state: "blocked",
      reason: errorMessage(error),
      ...(problemCode ? { problemCode } : {}),
    };
  }
  const { action, groupingReason, groupingStatus, hookReason, launchCwd, orientation, work } =
    session;
  const state = session.observedState ?? "unverified";
  return {
    ...label,
    created: create && action === "launch-requested",
    state,
    ...(action ? { action } : {}),
    ...(session.pane ? { pane: session.pane } : {}),
    ...(state !== "live" && session.reason ? { reason: session.reason } : {}),
    ...(launchCwd ? { launchCwd } : {}),
    ...(orientation ? { orientation } : {}),
    ...(work ? { work } : {}),
    ...(hookReason ? { hookReason } : {}),
    ...(groupingStatus ? { groupingStatus } : {}),
    ...(groupingReason ? { groupingReason } : {}),
    ...(await nameThread(context, session)),
  };
}

/** The directories of CREW that Codex must trust: its conversations' own one, and the checkout. */
const codexDirectories = (crewList: CrewList, crew: string): string[] => {
  const { codexNativeCwd, cwd } = crewEntry(crewList, crew);
  return [...new Set([codexNativeCwd, cwd])];
};

/** Those of DIRECTORIES that Codex does not trust, or cannot say so of. */
async function untrustedByCodex(
  ports: Ports,
  { codexControlSocket: socket }: CrewList,
  directories: string[],
): Promise<string[]> {
  const read = ports.codexTrust ?? codexTrust;
  const trusted = await Promise.all(
    directories.map((directory) =>
      socket === null ? false : read(socket, directory, false).catch(() => false),
    ),
  );
  return directories.filter((_directory, index) => !trusted[index]);
}

/**
 * Make sure that Codex trusts the directories of CREW, or throw. Otherwise its client asks at the launch,
 * and `thread/start` trusts without asking.
 */
async function trustCodex(
  ports: Ports,
  crewList: CrewList,
  crew: string,
  trust: Trust,
): Promise<void> {
  const socket = codexSocket(crewList);
  const call = ports.codexTrust ?? codexTrust;
  const untrusted: string[] = [];
  for (const directory of codexDirectories(crewList, crew)) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await call(socket, directory, false))) {
      untrusted.push(directory);
    }
  }
  for (const directory of untrusted) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await trust.allows(directory))) {
      throw trust.refusal(directory);
    }
  }
  for (const directory of untrusted) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await call(socket, directory, true))) {
      throw new Error(`Codex did not record that it trusts ${directory}`);
    }
  }
}

/** Choose the conversation of a new session of CREW, join it, and return the session's name. */
async function addSession(
  ports: Ports,
  crewList: CrewList,
  crew: string,
  harness: Harness,
  trust: Trust,
  settings: SessionSettings,
): Promise<string> {
  let conversation: string = randomUUID();
  if (harness === "codex") {
    const { base, codexNativeCwd } = crewEntry(crewList, crew);
    const socket = codexSocket(crewList);
    await trustCodex(ports, crewList, crew, trust);
    conversation = await (ports.codexThreadStart ?? startCodexThread)(socket, codexNativeCwd, base);
  }
  if (harness === "pi-roam") {
    const entry = crewEntry(crewList, crew);
    const ask = (request: RoamRequest) => piRoam(ports, crewList, settings, request);
    const { session } = ask({
      op: "create",
      project: groupName(crewList, entry),
      projectFolder: entry.codexNativeCwd,
      folder: entry.cwd,
      name: entry.base,
    });
    conversation = String(session);
    try {
      return joinCrew(ports, crewList.root, { conversation, crew, harness }).name;
    } catch (error) {
      // A session outside every crew would stay in Pi Roam.
      ask({ op: "archive", session: conversation });
      throw error;
    }
  }
  return joinCrew(ports, crewList.root, { conversation, crew, harness }).name;
}

/** Add sessions of HARNESS until each of CREWS has COUNT. A crew that fails keeps those it has. */
async function fillCrews(
  ports: Ports,
  crewList: CrewList,
  crews: string[],
  harness: Harness,
  count: number,
  trust: Trust,
  settings: SessionSettings,
): Promise<{ added: Set<string>; problems: Problem[] }> {
  const added = new Set<string>();
  const problems: Problem[] = [];
  for (const crew of crews) {
    const members = crewEntry(crewList, crew).sessions.filter(
      (name) => crewList.sessions[name]?.harness === harness,
    );
    try {
      for (let have = members.length; have < count; have++) {
        // eslint-disable-next-line no-await-in-loop
        added.add(await addSession(ports, crewList, crew, harness, trust, settings));
      }
    } catch (error) {
      problems.push(
        problem(
          problemCodeOf(error) ?? "session-not-created",
          `no ${harness} session created: ${errorMessage(error)}`,
          crew,
        ),
      );
    }
  }
  return { added, problems };
}

/** Tell the live sessions of CREWS whose crew has other sessions than their last message named. */
function tellCrews(context: SessionContext, crews: string[], check: CrewCheckReport): Problem[] {
  const { crewList } = context;
  return crews
    .flatMap((crew) => crewEntry(crewList, crew).sessions)
    .filter((name) => crewChanged(crewList, sessionEntry(crewList, name)))
    .filter((name) => context.observe(name)?.state === "live")
    .flatMap((name) => {
      const orientation = sendInstructions(context, name, workOf(check, name), "crew");
      return isUnsent(orientation) ? [unsentProblem(name, orientation)] : [];
    });
}

interface RunnerPorts {
  dk: DkPort;
  env: Env;
}

/** Keep a verified running runner, or start the workspace's runner and verify it. */
export function reconcileRunner(ports: RunnerPorts, root: string, notify: string[]): RunnerResult {
  const env = runnerEnv(ports.env);
  try {
    const status = runnerStatus(ports, root, env);
    if (runnerRunning(status)) {
      const pid = currentRunnerPid(status);
      if (pid === null) {
        throw new Error("Delivery Kit reports an incomplete runner identity or lock state");
      }
      return { pid, action: "kept" };
    }
    if (status.running !== false) {
      throw new Error("Delivery Kit status does not confirm both runner locks are free");
    }

    const pid = startRunner(ports, root, notify, env);

    const problems = verifyStarted(runnerStatus(ports, root, env), pid);
    if (problems.length) {
      throw new Error(`Started runner failed verification: ${problems.join("; ")}`);
    }
    return { pid, action: "started" };
  } catch (error) {
    return { action: "blocked", reason: errorMessage(error) };
  }
}

/** A problem, which blocks nothing, for each of RESULTS that has a REASON. */
const notices = (
  results: SessionResult[],
  code: ProblemCode,
  text: string,
  reason: (result: SessionResult) => string | undefined,
): Problem[] =>
  results.flatMap((result) => {
    const found = reason(result);
    return found === undefined ? [] : [problem(code, `${text}: ${found}`, result.name)];
  });

function mergePrompts(results: SessionResult[], prompts: PromptItem[]): SessionResult[] {
  return results.map((result) => {
    const prompt = prompts.find(({ name }) => name === result.name);
    if (!prompt) {
      return result;
    }
    return prompt.blocked
      ? {
          ...result,
          state: "blocked",
          reason: prompt.blocked,
          ...(prompt.problemCode ? { problemCode: prompt.problemCode } : {}),
        }
      : { ...result, prompt: CONFIRMED };
  });
}

/** How long start waits for a prompt it can type in. */
const READY_TIMEOUT_MS = 30000;

/**
 * Verify the group of a launched session, move it to its checkout, and then send it its startup
 * instructions. The group is the repository of the directory in which the session registers, so it
 * comes before the move. A session that does not arrive is blocked and preserved. One whose group is
 * not verified still moves.
 */
async function reachCheckout(
  context: SessionContext,
  result: SessionResult,
  trust: Trust,
): Promise<SessionResult> {
  const { launchCwd, name, work } = result;
  const { cwd } = sessionEntry(context.crewList, name);
  const pane = openPane(context, result);
  let established: Regrouped | undefined;
  try {
    const session = await pane.until(READY_TIMEOUT_MS, () =>
      pane.directory() === null ? null : pane.session,
    );
    if (!session) {
      throw new StepFailed("The session could not be verified");
    }
    const continued = result.action === "continued";
    if (continued && pane.trustSelection(cwd)) {
      await arriveIn(pane, cwd, trust);
    }
    established = await establishClaude(context, session, result.created);
    await moveSession(pane, cwd, READY_TIMEOUT_MS, continued, trust);
  } catch (error) {
    const exited = error instanceof FrontendExited;
    const ownCode = problemCodeOf(error);
    return {
      ...result,
      ...(established ? { group: established.group } : {}),
      ...(established?.busy ? { busy: true } : {}),
      state: "blocked",
      problemCode:
        exited && launchCwd
          ? "checkout-not-reached"
          : (ownCode ?? pane.session?.problemCode ?? "session-blocked"),
      reason: [
        exited
          ? `Frontend exited before it ${launchCwd ? "reached its checkout" : "was ready"}. ` +
            `Run workspace-kit start ${result.crew} --harness claude`
          : ownCode
            ? ""
            : pane.session?.reason,
        exited ? "" : errorMessage(error),
      ]
        .filter(Boolean)
        .join(". "),
    };
  }
  const moved = { ...result };
  delete moved.reason;
  return {
    ...moved,
    group: established.group,
    ...(established.busy ? { busy: true } : {}),
    state: "live",
    orientation: await instructMoved(
      context,
      name,
      work ?? { items: [], lost: [] },
      context.launchReason,
    ),
  };
}

/** Whether a Codex conversation kept its earlier directory because it was not idle at its launch. */
const deferred = ({ action, groupingStatus }: SessionResult): boolean =>
  action === "launch-requested" && groupingStatus === "deferred";

/** Schedule the regroup of a session that a turn kept from it. A failure is reported as its regroup. */
function scheduleBusy(
  { crewList, ports, stateDir }: SessionContext,
  result: SessionResult,
): SessionResult {
  if (!result.busy && !deferred(result)) {
    return result;
  }
  const at = new Date(ports.now()).toISOString();
  const regroup: LastRegroup = {
    at,
    action: "scheduled",
    reason: result.busy ? "The session was busy during start" : CODEX_NOT_IDLE,
  };
  try {
    scheduleRegroup(ports.tmux, crewList.root, result.name);
    recordRegroup(stateDir, sessionEntry(crewList, result.name).conversation, regroup);
    return { ...result, regroup };
  } catch (error) {
    return { ...result, regroup: { at, action: "failed", reason: errorMessage(error) } };
  }
}

/** Run a parsed `start` and return its exit code. */
export async function runStart(ports: Ports, request: Request): Promise<number> {
  const report = await startSessions(ports, request);
  printLifecycle(ports, request, report);
  return report.problems.length ? EXIT_PROBLEMS : EXIT_OK;
}

/** The directories of CREW that HARNESS can ask to trust. */
function trustDirectories(crewList: CrewList, crew: string, harness: Harness): string[] {
  const { claudeLaunchCwd, cwd } = crewEntry(crewList, crew);
  return {
    claude: [claudeLaunchCwd, cwd],
    codex: codexDirectories(crewList, crew),
    mistral: [],
    pi: [cwd],
    "pi-roam": [],
  }[harness];
}

/** Start the server that the sessions of HARNESS run in, unless it runs. */
function startServer(ports: Ports, settings: SessionSettings, harness: Harness, env: Env): void {
  if (harness === "codex") {
    (ports.codexServerStart ?? startCodexServer)(env);
  }
  if (harness === "pi-roam") {
    (ports.piRoamStart ?? startPiRoam)(settings["pi-roam"].server, env);
  }
}

/** Start the server of each of HARNESSES and make its trust. One whose server fails is unserved. */
async function serveHarnesses(
  ports: Ports,
  settings: WorkspaceSettings,
  request: Request,
  before: CrewList,
  harnesses: Harness[],
  directoriesOf: (harness: Harness) => string[],
): Promise<{ trusts: Map<Harness, Trust>; unserved: Map<Harness, string> }> {
  const env = ports.env ?? process.env;
  const ask = "ask" in ports ? ports.ask : terminalQuestion();
  const trusts = new Map<Harness, Trust>();
  const unserved = new Map<Harness, string>();
  for (const harness of harnesses) {
    const trust = new Trust(ask, request, harness, directoriesOf(harness));
    trusts.set(harness, trust);
    try {
      startServer(ports, settings, harness, env);
    } catch (error) {
      if (request.harness !== undefined) {
        throw error;
      }
      // The sessions of the other harnesses still start.
      unserved.set(harness, errorMessage(error));
      continue;
    }
    if (harness === "codex") {
      const directories = [...new Set(directoriesOf(harness))];
      // eslint-disable-next-line no-await-in-loop
      trust.narrow(await untrustedByCodex(ports, before, directories));
    }
  }
  return { trusts, unserved };
}

/** The problems of a start whose sessions ended as REPORT says. */
function startProblems(
  report: SessionResult[],
  notCreated: Problem[],
  runner: RunnerResult | null,
): Problem[] {
  return [
    ...notCreated,
    ...blockedProblems(report, runner),
    ...report
      .filter(({ orientation, state }) => state === "live" && isUnsent(orientation))
      .map(({ name, orientation }) => unsentProblem(name, orientation)),
    ...report
      .filter(({ regroup }) => regroup?.action === "failed")
      .map(({ name, regroup }) => problem("regroup-failed", String(regroup?.reason), name)),
    ...unverifiedGroupProblems(
      // A Codex conversation that is not idle at its launch keeps its earlier directory.
      report.map((result) => {
        const { name, regroup } = result;
        const group: Group | undefined = deferred(result)
          ? { state: "unverified", directory: null, reason: CODEX_NOT_IDLE }
          : result.group;
        return { name, ...(group ? { group } : {}), ...(regroup ? { regroup } : {}) };
      }),
    ),
    ...notices(
      report,
      "codex-thread-name-failed",
      "Codex thread name not set",
      ({ nameReason }) => nameReason,
    ),
    ...notices(
      report,
      "codex-thread-grouping-failed",
      "Codex conversation not grouped",
      ({ groupingReason }) => groupingReason,
    ),
    ...notices(
      report,
      "codex-pane-hook-failed",
      "Codex title hook not installed",
      ({ hookReason }) => hookReason,
    ),
  ];
}

/** Resume the wakes once every one of the sessions NAMES and the runner are verified. */
async function resumeWakes(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  names: string[],
  runner: RunnerResult | null,
  runnerPorts: RunnerPorts,
  wake: WakeControl,
): Promise<{ wakes: Json; problems: Problem[] }> {
  try {
    const ready = (session: Session) =>
      session.state === "live" &&
      remoteMatches(settings, session) &&
      modeMatches(settings, session);
    if (!observeSessions(readCrewList(ports, root), settings, ports, names).every(ready)) {
      throw new Error("Could not verify that every started session is live");
    }
    if (runner) {
      const status = runnerStatus(runnerPorts, root, runnerEnv(runnerPorts.env));
      if (verifyStarted(status, runner.pid).length) {
        throw new Error("Could not verify the Delivery Kit runner");
      }
    }
    await wake.set!(false);
    return { wakes: { paused: false, resumed: true }, problems: [] };
  } catch (error) {
    const reason = errorMessage(error);
    return {
      wakes: { paused: true, resumed: false, reason },
      problems: [
        problem("wakes-not-resumed", `not resumed: ${reason}. Run the start again`, "wakes"),
      ],
    };
  }
}

/** Answer the dialogs of the launched Claude sessions, and move each to its checkout. */
async function settleClaude(
  context: SessionContext,
  launched: SessionResult[],
  trusts: Map<Harness, Trust>,
): Promise<SessionResult[]> {
  const { crewList, settings } = context;
  const prompts = await confirmChannelPrompts(
    context.ports,
    60000,
    launched.flatMap(({ action, harness, launchCwd, name, pane, prompt }) => {
      const launching = action === "launch-requested" || action === "continued";
      if (!launching || prompt !== undefined || harness !== "claude" || !pane) {
        return [];
      }
      const directory = launchCwd ?? sessionEntry(crewList, name).cwd;
      const claude = openPane(context, { name, pane });
      const answerTrust = () => claude.answerTrust(trusts.get(harness)!, directory);
      return [{ name, pane, answerTrust }];
    }),
  );
  return Promise.all(
    mergePrompts(launched, prompts).map((result) =>
      result.prompt !== undefined &&
      (result.launchCwd || settings.claude.remoteControl || result.action === "continued")
        ? reachCheckout(context, result, trusts.get(result.harness)!)
        : result,
    ),
  );
}

/**
 * Start the sessions of the selected crews, or only the sessions `names` of `restart`. It is also the
 * recovery after a crash, so it relies on no record of an earlier process.
 */
export async function startSessions(
  ports: Ports,
  request: Request,
  launchReason: MessageReason = "start",
): Promise<LifecycleReport<SessionResult>> {
  const env = ports.env ?? process.env;
  const root = workspaceRoot(env, request);
  const settings = readWorkspaceSettings(root, ports.readFile);
  // Only a start of the whole workspace manages the runner.
  const whole = !request.addresses.length && !request.names.length;
  const wake = workspaceWakeControl(root, ports);
  const { stateDir } = workspaceLayout({ root });
  return withWorkspaceLifecycle({ stateDir }, async () => {
    // Read under the lock, so that two starts do not both add a session.
    const before = readCrewList(ports, root);
    const crews = namedCrews(before, request).map(({ address }) => address);
    assertNotifyAddresses(before, settings.deliveryNotify);
    const select = (crewList: CrewList) =>
      selectedSessions(crewList, request).map((name) => sessionEntry(crewList, name));
    const existing = select(before);
    if (!existing.length && request.harness === undefined) {
      throw new Error(
        "The selected crews have no session. Create one in each with --harness HARNESS",
      );
    }
    // With a harness, each crew can get a session of it. Else only the crews' own ones count.
    const members: { crew: string; harness: Harness }[] =
      request.harness === undefined
        ? existing
        : crews.map((crew) => ({ crew, harness: request.harness! }));
    const directoriesOf = (harness: Harness) =>
      members
        .filter((member) => member.harness === harness)
        .flatMap(({ crew }) => trustDirectories(before, crew, harness));
    const harnesses = [...new Set(members.map(({ harness }) => harness))];
    Trust.assertUsed(request.trust, harnesses.flatMap(directoriesOf));
    const { trusts, unserved } = await serveHarnesses(
      ports,
      settings,
      request,
      before,
      harnesses,
      directoriesOf,
    );
    const wakesWerePaused = wake.paused?.() === true;
    const { added, problems: notCreated } =
      request.harness === undefined
        ? { added: new Set<string>(), problems: [] }
        : await fillCrews(
            ports,
            before,
            crews,
            request.harness,
            request.count,
            trusts.get(request.harness)!,
            settings,
          );
    const crewList = added.size ? readCrewList(ports, root) : before;
    pruneConversations(crewList);
    const context = sessionContext(ports, settings, crewList, launchReason);
    const sessions = added.size ? select(crewList) : existing;
    const names = sessions.map(({ name }) => name);
    const check = crewCheck(ports, root, crews);
    const launched: SessionResult[] = [];
    for (const { crew, harness, name } of sessions) {
      const reason = unserved.get(harness);
      launched.push(
        reason === undefined
          ? // eslint-disable-next-line no-await-in-loop
            await startSession(context, check, name, added.has(name), trusts.get(harness)!)
          : { name, crew, harness, created: false, state: "blocked", reason },
      );
    }
    const settled = await settleClaude(context, launched, trusts);
    const runnerPorts: RunnerPorts = { dk: ports.dk ?? workspaceDk(root), env };
    const runner =
      whole && settings.deliveryManaged
        ? reconcileRunner(runnerPorts, root, settings.deliveryNotify)
        : null;
    // Last, because a scheduled regroup waits only a bounded time for the locks of start.
    const report = settled.map((result) => scheduleBusy(context, result));
    const problems = [
      ...startProblems(report, notCreated, runner),
      ...tellCrews(context, crews, check),
    ];
    let wakes: Json = { paused: wakesWerePaused, resumed: false };
    const blocked =
      notCreated.length > 0 ||
      report.some(({ state }) => state === "blocked") ||
      runner?.action === "blocked";
    if (wakesWerePaused && !blocked) {
      const resumed = await resumeWakes(ports, root, settings, names, runner, runnerPorts, wake);
      wakes = resumed.wakes;
      problems.push(...resumed.problems);
    }
    const scheduled = report.some(({ regroup }) => regroup?.action === "scheduled");
    return {
      sessions: report,
      runner,
      wakes,
      ...(scheduled ? { detachedOutput: detachedOutput(root) } : {}),
      problems,
    };
  });
}
