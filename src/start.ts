// `workspace-kit start`: resume the sessions of the selected crews, and with --harness also create the
// missing ones. A start of the whole workspace also starts a managed Delivery Kit runner. Paused wakes
// resume once every started session and the runner are verified.
import { randomUUID } from "node:crypto";

import { settleClaude, unfinishedClaude } from "./claude-start.ts";
import { codexDirectories, nameCodexSession, trustCodex, untrustedByCodex } from "./codex-start.ts";
import { startCodexServer, startCodexThread } from "./codex-thread.ts";
import { workspaceRoot } from "./command-line.ts";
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
  type WakeControl,
  wakeControl,
  workOf,
  workspaceLayout,
} from "./coordination-cli.ts";
import {
  assertNotifyAddresses,
  type RunnerPorts,
  type RunnerResult,
  runnerVerified,
  startManagedRunner,
  workspaceDk,
} from "./delivery-runner.ts";
import { blockedProblems, type LifecycleReport, printLifecycle } from "./lifecycle-report.ts";
import { piRoam, roamProject, startPiRoam } from "./pi-roam.ts";
import { settlePi } from "./pi-start.ts";
import { type Problem, problem, type ProblemCode, problemCodeOf } from "./problems.ts";
import { pruneConversations } from "./prune.ts";
import { type SessionContext, sessionContext } from "./session-context.ts";
import {
  CODEX_NOT_IDLE,
  detachedOutput,
  recordRegroup,
  scheduleRegroup,
  unverifiedGroupProblems,
} from "./session-grouping.ts";
import { launchPlanned, sendInstructions, unsentProblems } from "./session-launch.ts";
import { observeSessions } from "./session-observation.ts";
import { modeMatches, remoteMatches } from "./session-plan.ts";
import { crewChanged, type MessageReason } from "./startup-message.ts";
import { terminalQuestion, Trust } from "./trust.ts";
import type {
  CrewCheckReport,
  CrewList,
  Env,
  Group,
  Harness,
  Json,
  LastRegroup,
  Ports,
  Request,
  RoamRequest,
  Session,
  SessionEntry,
  SessionSettings,
  StartRequest,
  StartResult,
  WorkspaceSettings,
} from "./types.ts";
import { errorMessage } from "./values.ts";
import { withWorkspaceLifecycle } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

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
): Promise<StartResult> {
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
    const found = unfinishedClaude(context, workOf(check, name), name);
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
  const { action, groupingReason, groupingStatus, hookReason, launchCwd, startupMessage, work } =
    session;
  const state = session.observedState ?? "unverified";
  return {
    ...label,
    created: create && action === "started",
    state,
    ...(action ? { action } : {}),
    ...(session.pane ? { pane: session.pane } : {}),
    ...(session.tmuxSession ? { tmuxSession: session.tmuxSession } : {}),
    ...(state !== "live" && session.reason ? { reason: session.reason } : {}),
    ...(launchCwd ? { launchCwd } : {}),
    ...(startupMessage ? { startupMessage } : {}),
    ...(work ? { work } : {}),
    ...(hookReason ? { hookReason } : {}),
    ...(groupingStatus ? { groupingStatus } : {}),
    ...(groupingReason ? { groupingReason } : {}),
    ...(await nameCodexSession(context, session)),
  };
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
      project: roamProject(crewList, entry),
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
    .flatMap((name) =>
      unsentProblems(name, sendInstructions(context, name, workOf(check, name), "crew")),
    );
}

/** A problem, which blocks nothing, for each of RESULTS that has a REASON. */
const notices = (
  results: StartResult[],
  code: ProblemCode,
  text: string,
  reason: (result: StartResult) => string | undefined,
): Problem[] =>
  results.flatMap((result) => {
    const found = reason(result);
    return found === undefined ? [] : [problem(code, `${text}: ${found}`, result.name)];
  });

/** Whether a Codex conversation kept its earlier directory because it was not idle at its launch. */
const deferred = ({ action, groupingStatus }: StartResult): boolean =>
  action === "started" && groupingStatus === "deferred";

/** Schedule the regroup of a session that a turn kept from it. A failure is reported as its regroup. */
function scheduleBusy(
  { crewList, ports, stateDir }: SessionContext,
  result: StartResult,
): StartResult {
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
  const root = workspaceRoot(ports.env ?? process.env, request);
  const settings = readWorkspaceSettings(root);
  const report = await withWorkspaceLifecycle(workspaceLayout({ root }), () =>
    startSessions(ports, root, settings, request),
  );
  return printLifecycle(ports, request, report);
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

/**
 * Start the server of each of HARNESSES and make its trust. One whose server fails is unserved, or fails
 * the start when --harness names it.
 */
async function serveHarnesses(
  ports: Ports,
  settings: WorkspaceSettings,
  request: StartRequest,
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
  report: StartResult[],
  notCreated: Problem[],
  runner: RunnerResult | null,
): Problem[] {
  return [
    ...notCreated,
    ...blockedProblems(report, runner),
    ...report
      .filter(({ state }) => state === "live")
      .flatMap(({ name, startupMessage }) => unsentProblems(name, startupMessage)),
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

/** Launch each of SESSIONS, or block it for the reason that UNSERVED has for its harness. */
async function launchSessions(
  context: SessionContext,
  check: CrewCheckReport,
  sessions: SessionEntry[],
  added: Set<string>,
  trusts: Map<Harness, Trust>,
  unserved: Map<Harness, string>,
): Promise<StartResult[]> {
  const launched: StartResult[] = [];
  for (const { crew, harness, name } of sessions) {
    const reason = unserved.get(harness);
    launched.push(
      reason === undefined
        ? // eslint-disable-next-line no-await-in-loop
          await startSession(context, check, name, added.has(name), trusts.get(harness)!)
        : { name, crew, harness, created: false, state: "blocked", reason },
    );
  }
  return launched;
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
    if (runner && !runnerVerified(runnerPorts, root, runner.pid)) {
      throw new Error("Could not verify the Delivery Kit runner");
    }
    wake.set(false);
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

/**
 * Start the sessions that REQUEST selects, and create those that its harness lacks. The caller holds the
 * lifecycle lock. It is also the recovery after a crash, so it relies on no record of an earlier process.
 */
export async function startSessions(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  request: StartRequest,
  launchReason: MessageReason = "start",
): Promise<LifecycleReport<StartResult>> {
  const env = ports.env ?? process.env;
  // Only a start of the whole workspace manages the runner.
  const whole = !request.addresses.length && !request.names.length;
  const wake = wakeControl(ports, root);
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
  const wakesWerePaused = wake.paused();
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
  const launched = await launchSessions(context, check, sessions, added, trusts, unserved);
  const settled = await settleClaude(context, launched, trusts);
  const runnerPorts: RunnerPorts = { dk: ports.dk ?? workspaceDk(root), env };
  const runner =
    whole && settings.deliveryManaged
      ? startManagedRunner(runnerPorts, root, settings.deliveryNotify)
      : null;
  // After the launches and the runner, because a scheduled regroup waits a bounded time for the lock.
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
}
