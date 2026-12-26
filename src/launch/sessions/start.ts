// `crew start`: resume the sessions of the selected crews, and with --harness also create the missing
// ones. A start of the whole workspace also starts a managed Delivery Kit runner. Paused wakes
// resume once every started session and the runner are verified.
import { randomUUID } from "node:crypto";

import { errorMessage } from "../../core/errors.ts";
import type { Json } from "../../core/validate.ts";
import type { Harness } from "../../registry/schema.ts";
import { settleClaude, unfinishedClaude } from "../claude/start.ts";
import {
  codexDirectories,
  nameCodexSession,
  trustCodex,
  untrustedByCodex,
} from "../codex/start.ts";
import { startCodexServer, startCodexThread } from "../codex/thread.ts";
import type { CrewCheckReport, CrewList, LeadChange, SessionEntry } from "../coordination.ts";
import {
  crewEntry,
  launchDecision,
  namedCrews,
  selectedSessions,
  sessionEntry,
  workOf,
} from "../crewList.ts";
import {
  assertNotifyAddresses,
  type RunnerPorts,
  type RunnerResult,
  runnerVerified,
  startManagedRunner,
  workspaceDk,
} from "../delivery/deliveryRunner.ts";
import { crewChanged, type MessageReason } from "../instructions/startupMessage.ts";
import { piRoam, roamProject, startPiRoam } from "../pi/roam.ts";
import { settlePi } from "../pi/start.ts";
import { type Problem, problem, type ProblemCode, problemCodeOf } from "../problems.ts";
import type { Report } from "../report.ts";
import type {
  Env,
  LastRegroup,
  Ports,
  RoamRequest,
  Session,
  SessionSettings,
  StartRequest,
  StartResult,
  TransferRequest,
  WorkspaceSettings,
} from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { type SessionContext, sessionContext } from "./context.ts";
import {
  CODEX_NOT_IDLE,
  detachedOutput,
  recordRegroup,
  scheduleRegroup,
  unverifiedGroupProblems,
} from "./grouping.ts";
import { launchPlanned, sendInstructions, unsentProblems } from "./launch.ts";
import { blockedProblems, type LifecycleReport, lifecycleReport } from "./lifecycleReport.ts";
import { observeSessions } from "./observation.ts";
import { isStopped, unappliedSetting } from "./plan.ts";
import { pruneConversations } from "./prune.ts";
import { terminalQuestion, Trust } from "./trust.ts";
import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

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
    const observed = harness === "codex" ? context.observe(name) : undefined;
    if (observed && isStopped(observed)) {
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
  const { action, busy, group, hookReason, launchCwd, startupMessage, work } = session;
  const state = String(session.state);
  const created = create && action === "started";
  return {
    ...label,
    created,
    state,
    ...(action ? { action: created ? "created" : action } : {}),
    ...(session.pane ? { pane: session.pane } : {}),
    ...(session.tmuxSession ? { tmuxSession: session.tmuxSession } : {}),
    ...(state !== "live" && session.reason ? { reason: session.reason } : {}),
    ...(launchCwd ? { launchCwd } : {}),
    ...(startupMessage ? { startupMessage } : {}),
    ...(work ? { work } : {}),
    ...(hookReason ? { hookReason } : {}),
    ...(group ? { group } : {}),
    ...(busy ? { busy } : {}),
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
    await trustCodex(ports, crewList, crew, trust);
    conversation = await (ports.codexThreadStart ?? startCodexThread)(
      crewList.codexControlSocket,
      codexNativeCwd,
      base,
    );
  }
  const join = async () =>
    (await ports.coordination.joinCrew({ conversation, crew, harness })).name;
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
      return await join();
    } catch (error) {
      // A session outside every crew would stay in Pi Roam.
      ask({ op: "archive", session: conversation });
      throw error;
    }
  }
  return join();
}

/** Add a session of HARNESS to each of CREWS that has none. */
async function fillCrews(
  ports: Ports,
  crewList: CrewList,
  crews: string[],
  harness: Harness,
  trust: Trust,
  settings: SessionSettings,
): Promise<{ added: Set<string>; problems: Problem[] }> {
  const added = new Set<string>();
  const problems: Problem[] = [];
  for (const crew of crews) {
    const { sessions } = crewEntry(crewList, crew);
    if (sessions.some((name) => crewList.sessions[name]?.harness === harness)) {
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      added.add(await addSession(ports, crewList, crew, harness, trust, settings));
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

/** Make the session of HARNESS the lead of each of CREWS where REPORT has it live. Others keep theirs. */
async function changeLeads(
  { coordination }: Ports,
  crews: string[],
  harness: Harness,
  report: StartResult[],
): Promise<{ leads: readonly LeadChange[]; problems: Problem[] }> {
  const kept = (names: string[], reason: string) =>
    names.map((crew) =>
      problem("lead-not-changed", `the lead of the crew did not change: ${reason}`, crew),
    );
  const live = crews.filter((crew) =>
    report.some((session) => session.crew === crew && session.state === "live"),
  );
  const problems = kept(
    crews.filter((crew) => !live.includes(crew)),
    `its ${harness} session is not live. Run crew transfer again once it is`,
  );
  if (!live.length) {
    return { leads: [], problems };
  }
  try {
    return { leads: await coordination.transferLead(live, harness), problems };
  } catch (error) {
    return { leads: [], problems: [...problems, ...kept(live, errorMessage(error))] };
  }
}

/** Tell the live sessions of CREWS whose crew has other sessions than their last message named. */
async function tellCrews(
  context: SessionContext,
  crews: string[],
  check: CrewCheckReport,
): Promise<Problem[]> {
  const { crewList } = context;
  const names = crews
    .flatMap((crew) => crewEntry(crewList, crew).sessions)
    .filter((name) => crewChanged(crewList, sessionEntry(crewList, name)))
    .filter((name) => context.observe(name)?.state === "live");
  const problems: Problem[] = [];
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    const sent = await sendInstructions(context, name, workOf(check, name), "crew");
    problems.push(...unsentProblems(name, sent));
  }
  return problems;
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

/** Schedule the regroup of a session that a turn kept from it. A failure is reported as its regroup. */
function scheduleBusy(context: SessionContext, result: StartResult): StartResult {
  const { crewList, ports, stateDir } = context;
  if (!result.busy) {
    return result;
  }
  const at = new Date(ports.now()).toISOString();
  const regroup: LastRegroup = {
    at,
    action: "scheduled",
    reason: result.harness === "codex" ? CODEX_NOT_IDLE : "The session was busy during start",
  };
  try {
    scheduleRegroup(context, result.name);
    recordRegroup(stateDir, sessionEntry(crewList, result.name).conversation, regroup);
    return { ...result, regroup };
  } catch (error) {
    return { ...result, regroup: { at, action: "failed", reason: errorMessage(error) } };
  }
}

/** Start the sessions that REQUEST selects, and create those that its harness lacks. */
export async function runStart(ports: Ports, request: StartRequest): Promise<Report> {
  const settings = readWorkspaceSettings(request.root);
  return lifecycleReport(
    await withWorkspaceLifecycle(workspaceLayout(request), () =>
      startSessions(ports, settings, request),
    ),
  );
}

/** Start the session of a harness in each crew of REQUEST, and make those that are live the lead. */
export async function runTransfer(
  ports: Ports,
  { addresses, harness, root }: TransferRequest,
): Promise<{ leads: readonly LeadChange[]; report: Report }> {
  const settings = readWorkspaceSettings(root);
  const request = { addresses, harness, names: [], root, trust: [] };
  const { leads = [], ...started } = await withWorkspaceLifecycle(workspaceLayout({ root }), () =>
    startSessions(ports, settings, request, "start", harness),
  );
  return { leads, report: lifecycleReport(started) };
}

/** The directories of CREW that HARNESS can ask to trust. */
function trustDirectories(crewList: CrewList, crew: string, harness: Harness): string[] {
  const { claudeLaunchCwd, cwd } = crewEntry(crewList, crew);
  return {
    claude: [claudeLaunchCwd, cwd],
    codex: codexDirectories(crewList, crew),
    vibe: [],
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
    const trust = new Trust(ask, ports, request, harness, directoriesOf(harness));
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
      // A Codex session that ran before, and whose turn keeps it from its group, is not this start's.
      report.filter(({ action, group }) => action !== "kept" || group?.reason !== CODEX_NOT_IDLE),
    ),
    ...notices(
      report,
      "codex-thread-name-failed",
      "Codex thread name not set",
      ({ nameReason }) => nameReason,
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
): Promise<{ wakes: Json; problems: Problem[] }> {
  try {
    const ready = (session: Session) =>
      session.state === "live" && unappliedSetting(settings, session) === null;
    if (!observeSessions(ports.coordination.crewList(), settings, ports, names).every(ready)) {
      throw new Error("Could not verify that every started session is live");
    }
    if (runner && !runnerVerified(runnerPorts, root, runner.pid)) {
      throw new Error("Could not verify the Delivery Kit runner");
    }
    await ports.coordination.setWakesPaused(false);
    return { wakes: { paused: false, resumed: true }, problems: [] };
  } catch (error) {
    const reason = errorMessage(error);
    return {
      wakes: { paused: true, resumed: false, reason },
      problems: [
        problem("wakes-not-resumed", `not resumed: ${reason}. Run crew start again`, "wakes"),
      ],
    };
  }
}

/**
 * As runStart, under the lifecycle lock of the caller. It is also the recovery after a crash, so it
 * relies on no record of an earlier process. The sessions of the harness LEAD become the leads.
 */
export async function startSessions(
  ports: Ports,
  settings: WorkspaceSettings,
  request: StartRequest,
  launchReason: MessageReason = "start",
  lead?: Harness,
): Promise<LifecycleReport<StartResult> & { leads?: readonly LeadChange[] }> {
  const { coordination } = ports;
  const { root } = request;
  const env = ports.env ?? process.env;
  // Only a start of the whole workspace manages the runner.
  const whole = !request.addresses.length && !request.names.length;
  // Read under the lock, so that two starts do not both add a session.
  const before = coordination.crewList();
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
  const wakesWerePaused = coordination.wakesPaused();
  const { added, problems: notCreated } =
    request.harness === undefined
      ? { added: new Set<string>(), problems: [] }
      : await fillCrews(
          ports,
          before,
          crews,
          request.harness,
          trusts.get(request.harness)!,
          settings,
        );
  const crewList = added.size ? coordination.crewList() : before;
  pruneConversations(crewList);
  const context = sessionContext(ports, settings, crewList, launchReason);
  const sessions = added.size ? select(crewList) : existing;
  const names = sessions.map(({ name }) => name);
  const check = await coordination.crewCheck(crews);
  const launched = await launchSessions(context, check, sessions, added, trusts, unserved);
  const settled = await settleClaude(context, launched, trusts);
  const runnerPorts: RunnerPorts = { dk: ports.dk ?? workspaceDk(root), env };
  const runner =
    whole && settings.deliveryManaged
      ? startManagedRunner(runnerPorts, root, settings.deliveryNotify)
      : null;
  // After the launches and the runner, because a scheduled regroup waits a bounded time for the lock.
  const report = settled.map((result) => scheduleBusy(context, result));
  const change = lead === undefined ? null : await changeLeads(ports, crews, lead, report);
  const led = change?.leads.length
    ? sessionContext(ports, settings, coordination.crewList(), launchReason)
    : context;
  const problems = [
    ...startProblems(report, notCreated, runner),
    ...(change?.problems ?? []),
    ...(await tellCrews(led, crews, check)),
  ];
  let wakes: Json = { paused: wakesWerePaused, resumed: false };
  const blocked =
    notCreated.length > 0 ||
    report.some(({ state }) => state === "blocked") ||
    runner?.action === "blocked";
  if (wakesWerePaused && !blocked) {
    const resumed = await resumeWakes(ports, root, settings, names, runner, runnerPorts);
    wakes = resumed.wakes;
    problems.push(...resumed.problems);
  } else if (wakesWerePaused) {
    const message =
      "still paused, so messages wake no session. Fix the other problems, then run crew start again";
    problems.push(problem("wakes-not-resumed", message, "wakes"));
  }
  const scheduled = report.some(({ regroup }) => regroup?.action === "scheduled");
  return {
    sessions: report,
    ...(change ? { leads: change.leads } : {}),
    runner,
    wakes,
    ...(scheduled ? { detachedOutput: detachedOutput(root) } : {}),
    problems,
  };
}
