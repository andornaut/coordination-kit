// `session start`: resume the sessions of the selected roles, and with --harness also create the
// missing ones. A start of the whole workspace also starts a managed Delivery Kit runner. Paused
// wakes resume once every started session and the runner are verified. With --task or
// --work it creates one session and gives it a one-off task or a work item.
import { randomUUID } from "node:crypto";

import { grokExists } from "../../adapters/grok/session.ts";
import { vibeInstallation } from "../../adapters/vibe/installation.ts";
import { vibeExists } from "../../adapters/vibe/session.ts";
import {
  isOneOff,
  oneOffBase,
  roleOf,
  sessionArgs,
  sessionLabel,
  splitAddress,
} from "../../core/address.ts";
import { workspaceNameAt } from "../../core/configuration/layout.ts";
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
import type {
  ItemStart,
  LeadChange,
  SessionCheckReport,
  SessionEntry,
  SessionList,
} from "../coordination.ts";
import {
  assertNotifyAddresses,
  type RunnerResult,
  startManagedRunner,
  workspaceDk,
} from "../delivery/deliveryRunner.ts";
import { type MessageReason, sessionsChanged } from "../instructions/startupMessage.ts";
import { piRoam, setRoamDefaults, startPiRoam } from "../pi/roam.ts";
import { settlePi, settlePiRoam } from "../pi/start.ts";
import { type Problem, problem, type ProblemCode, problemCodeOf } from "../problems.ts";
import { Refusal } from "../refusal.ts";
import type { Report } from "../report.ts";
import {
  codexSocket,
  launchDecision,
  namedRoles,
  roleEntry,
  selectedRoles,
  selectedSessions,
  sessionEntry,
  workOf,
} from "../sessionList.ts";
import type {
  Env,
  LastRegroup,
  Ports,
  RoamRequest,
  Session,
  SessionSettings,
  StartRequest,
  StartResult,
  WorkspaceSettings,
} from "../types.ts";
import { opening } from "../vibe/start.ts";
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { archivedWarnings, startableSessions } from "./archived.ts";
import { failedLaunch, settleConnected, unconnectedProblems } from "./connection.ts";
import { observeCurrent, type SessionContext, sessionContext } from "./context.ts";
import {
  CODEX_NOT_IDLE,
  detachedOutput,
  recordRegroup,
  runDetachedFor,
  unverifiedGroupProblems,
} from "./grouping.ts";
import { keepEffort, launchPlanned, sendInstructions, unsentProblems } from "./launch.ts";
import { blockedProblems, type LifecycleReport, lifecycleReport } from "./lifecycleReport.ts";
import { observeSessions } from "./observation.ts";
import { isStopped, unappliedSetting } from "./plan.ts";
import { pruneConversations } from "./prune.ts";
import { endArchived, stopSessions } from "./stop.ts";
import { pruneTasks, sendTask } from "./task.ts";
import { terminalQuestion, Trust } from "./trust.ts";
import { updateHarnesses } from "./update.ts";
import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

/**
 * Launch the session NAME, or keep it when it is live. CHECK is the session check before the
 * launch, and FRESH is whether start added the session.
 */
async function startSession(
  context: SessionContext,
  check: SessionCheckReport,
  name: string,
  fresh: boolean,
  trust: Trust,
): Promise<StartResult> {
  const entry = sessionEntry(context.sessionList, name);
  const { address, harness } = entry;
  const label = { name, address, harness, created: false };
  const decision = launchDecision(
    check.sessions.find((session) => session.name === name),
    entry,
    fresh,
    context.sessionList.codexControlSocket,
  );
  if ("reason" in decision) {
    return { ...label, state: "blocked", reason: decision.reason };
  }
  const { create } = decision;
  const beside = harness === "grok" || harness === "vibe";
  const trusted = beside && trust.covers(entry.cwd);
  let session: Session;
  try {
    if (harness === "claude") {
      await endArchived(context, name);
    }
    const found = unfinishedClaude(context, workOf(check, name), name);
    if (found) {
      return { ...label, created: create, state: "live", ...found };
    }
    const observed = harness === "codex" ? context.observe(name) : undefined;
    if (observed && isStopped(observed)) {
      await trustCodex(context.ports, context.sessionList, address, trust);
    }
    if (harness === "pi") {
      await settlePi(context, name, trust, true);
    }
    if (beside && failedLaunch(context, name, trusted)) {
      // Nothing runs in it, and a launch opens the conversation again.
      await stopSessions(context, [name], true);
    }
    session = await launchPlanned(context, {
      create,
      fresh: create || fresh,
      name,
      trusted,
      ...(harness === "pi" ? { settle: () => settlePi(context, name, trust) } : {}),
      ...(harness === "pi-roam" ? { settle: () => settlePiRoam(context, name) } : {}),
      ...(beside
        ? { settle: () => settleConnected(context, name, harness === "vibe" ? opening : undefined) }
        : {}),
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
  // Codex has the conversation of a new session before its launch.
  const created = (create || fresh) && action === "started";
  return {
    ...label,
    created,
    state,
    ...(action ? { action: created ? "created" : action } : {}),
    ...(session.pane ? { pane: session.pane } : {}),
    ...(session.tmuxSession ? { tmuxSession: session.tmuxSession } : {}),
    ...(session.server ? { server: session.server } : {}),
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

/** Choose the conversation of a new session of ADDRESS, join it, and return the session's name. */
async function addSession(
  ports: Ports,
  sessionList: SessionList,
  address: string,
  harness: Harness,
  trust: Trust,
  settings: SessionSettings,
): Promise<string> {
  let conversation: string = randomUUID();
  if (harness === "codex") {
    const { base } = roleEntry(sessionList, address);
    await trustCodex(ports, sessionList, address, trust);
    conversation = await (ports.codexThreadStart ?? startCodexThread)(
      codexSocket(sessionList),
      sessionList.root,
      base,
      settings.codex,
    );
  }
  const join = async () =>
    (await ports.coordination.joinSession({ conversation, address, harness })).name;
  if (harness === "pi-roam") {
    const entry = roleEntry(sessionList, address);
    const ask = (request: RoamRequest) => piRoam(ports, settings, request);
    const { effort, model } = settings["pi-roam"];
    const { session } = ask({
      op: "create",
      project: workspaceNameAt(sessionList.root),
      projectFolder: sessionList.root,
      folder: entry.cwd,
      name: entry.base,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { thinking: effort }),
    });
    conversation = String(session);
    try {
      return await join();
    } catch (error) {
      // A session outside every role would stay in Pi Roam.
      ask({ op: "archive", session: conversation });
      throw error;
    }
  }
  return join();
}

/** Add a session of HARNESS to each of ROLES, which have none. */
async function fillRoles(
  ports: Ports,
  sessionList: SessionList,
  roles: string[],
  harness: Harness,
  trust: Trust,
  settings: SessionSettings,
): Promise<{ added: Set<string>; problems: Problem[] }> {
  const added = new Set<string>();
  const problems: Problem[] = [];
  for (const address of roles) {
    try {
      // eslint-disable-next-line no-await-in-loop
      added.add(await addSession(ports, sessionList, address, harness, trust, settings));
    } catch (error) {
      problems.push(
        problem(
          problemCodeOf(error) ?? "session-not-created",
          `no ${harness} session created: ${errorMessage(error)}`,
          address,
        ),
      );
    }
  }
  return { added, problems };
}

/**
 * Make the session of HARNESS the lead of each of ADDRESSES where REPORT has it live. Others keep
 * theirs.
 */
async function changeLeads(
  { coordination }: Ports,
  roles: string[],
  harness: Harness,
  report: StartResult[],
): Promise<{ leads: readonly LeadChange[]; problems: Problem[] }> {
  const kept = (names: string[], reason: (address: string) => string) =>
    names.map((address) =>
      problem(
        "lead-not-changed",
        `the lead of the role did not change: ${reason(address)}`,
        address,
      ),
    );
  const live = roles.filter((address) =>
    report.some((session) => session.address === address && session.state === "live"),
  );
  const problems = kept(
    roles.filter((address) => !live.includes(address)),
    (address) =>
      `its ${harness} session is not live. Fix that, then run ` +
      `session start ${address} --harness ${harness} --lead again`,
  );
  if (!live.length) {
    return { leads: [], problems };
  }
  try {
    return { leads: await coordination.setLead(live, harness), problems };
  } catch (error) {
    return { leads: [], problems: [...problems, ...kept(live, () => errorMessage(error))] };
  }
}

/**
 * Tell the live sessions of ADDRESSES whose role has other sessions than their last message named.
 */
async function tellSessions(
  context: SessionContext,
  roles: string[],
  check: SessionCheckReport,
): Promise<Problem[]> {
  const { sessionList } = context;
  const names = roles
    .flatMap((address) => roleEntry(sessionList, address).sessions)
    .filter((name) => sessionsChanged(sessionList, sessionEntry(sessionList, name)))
    .filter((name) => context.observe(name)?.state === "live");
  const problems: Problem[] = [];
  for (const name of names) {
    // eslint-disable-next-line no-await-in-loop
    const sent = await sendInstructions(context, name, workOf(check, name), "roster");
    problems.push(...unsentProblems(sessionEntry(sessionList, name), sent));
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
    return found === undefined ? [] : [problem(code, `${text}: ${found}`, sessionLabel(result))];
  });

/**
 * Schedule the regroup of a session that a turn kept from it. A failure is reported as its regroup.
 */
function scheduleBusy(context: SessionContext, result: StartResult): StartResult {
  const { ports, sessionList, stateDir } = context;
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
    runDetachedFor(context, "regroup", result.name);
    recordRegroup(stateDir, sessionEntry(sessionList, result.name).conversation, regroup);
    return { ...result, regroup };
  } catch (error) {
    return { ...result, regroup: { at, action: "failed", reason: errorMessage(error) } };
  }
}

/** Update the harnesses of the sessions that REQUEST launches or creates, unless it is refused. */
function updateLaunched(
  ports: Ports,
  settings: WorkspaceSettings,
  request: StartRequest,
): Promise<Problem[]> {
  const { before: sessionList, existing, lacking } = startPlan(ports, settings, request);
  const { harness } = request;
  const names = existing.map(({ name }) => name);
  const stopped = observeSessions(sessionList, settings, ports, names).filter(isStopped);
  return updateHarnesses(ports, settings, sessionList, [
    ...(harness !== undefined && lacking.length > 0 ? [harness] : []),
    ...stopped.map((session) => session.harness),
  ]);
}

/** Start the sessions that ASKED selects, and create those that its harness lacks. */
export async function runStart(ports: Ports, asked: StartRequest): Promise<Report> {
  // Only a message gives a one-off session its work.
  if (
    startsOneOff(asked) &&
    asked.harness === "vibe" &&
    vibeInstallation(ports.env ?? process.env) === null
  ) {
    throw new Refusal(
      "session-not-connected",
      "a one-off session needs a Vibe that messages wake: one that uv or pipx installed, on the PATH",
    );
  }
  const settings = readWorkspaceSettings(asked.root);
  /** What was asked, for a one-off session with the address that it gets now, or its refusal. */
  const current = async (): Promise<StartRequest> => {
    const { coordination } = ports;
    const item = itemStart(asked);
    return item !== undefined
      ? { ...asked, addresses: [await coordination.itemAddress(item)] }
      : asked.task !== undefined
        ? { ...asked, addresses: [await coordination.nextTask(asked.addresses[0]!)] }
        : asked;
  };
  const updates = await updateLaunched(ports, settings, await current());
  return lifecycleReport(
    await withWorkspaceLifecycle(workspaceLayout(asked), async () => {
      // Under the lock, so that two starts do not give one address twice.
      const request = await current();
      const started = await startSessions(ports, settings, request);
      const sessionList = ports.coordination.sessionList();
      const context = sessionContext(ports, settings, sessionList);
      const given = await giveTask(context, request, started);
      const report = await giveItem(context, itemStart(asked), given);
      const warnings = [
        ...report.warnings,
        ...updates,
        ...archivedWarnings(ports, settings, request),
        ...setRoamDefaults(ports, sessionList, settings, report.sessions),
      ];
      return { ...report, warnings };
    }),
  );
}

/**
 * Send the one-off task of REQUEST, if any, to the session that the start created. A session that is
 * blocked gets it too, and reads it once a later start brings the session up.
 */
async function giveTask(
  context: SessionContext,
  request: StartRequest,
  report: LifecycleReport<StartResult>,
): Promise<LifecycleReport<StartResult>> {
  const { harness, task } = request;
  if (task === undefined || harness === undefined) {
    return report;
  }
  const session = { address: request.addresses[0]!, harness };
  const name = report.sessions[0]?.name;
  const failed = (reason: string) => ({
    ...report,
    problems: [
      ...report.problems,
      problem("task-not-sent", `the task was not sent: ${reason}`, sessionLabel(session)),
    ],
  });
  if (name === undefined) {
    return failed("no session was created. Fix that, then give session start the task again");
  }
  try {
    const id = await sendTask(context, name, task);
    return { ...report, sessions: report.sessions.map((result) => ({ ...result, task: id })) };
  } catch (error) {
    const args = sessionArgs(session);
    return failed(
      `${errorMessage(error)}. Run session stop ${args} and session remove ${args}, ` +
        "then give session start the task again",
    );
  }
}

/** The start of the work item that REQUEST names, if any. */
const itemStart = ({ addresses, harness, work }: StartRequest): ItemStart | undefined =>
  work === undefined || harness === undefined
    ? undefined
    : { address: addresses[0]!, harness, ...work };

/**
 * Give the item of START, if any, to the session that the start created or found. As a task, a session
 * that is blocked gets it too.
 */
async function giveItem(
  { ports }: SessionContext,
  start: ItemStart | undefined,
  report: LifecycleReport<StartResult>,
): Promise<LifecycleReport<StartResult> & { warnings: Problem[] }> {
  if (start === undefined) {
    return { ...report, warnings: [] };
  }
  const { item } = start;
  const failed = (reason: string) => ({
    ...report,
    problems: [
      ...report.problems,
      problem("work-not-assigned", `not assigned: ${reason}. Run the same command again`, item),
    ],
    warnings: [],
  });
  if (!report.sessions.length) {
    return failed("no session was created");
  }
  try {
    const { id, unshared, unwoken, warnings } = await ports.coordination.giveItem(
      start,
      ports.sleep,
    );
    return {
      ...report,
      problems: [
        ...report.problems,
        ...(unshared === null ? [] : [problem("work-not-synced", unshared, item)]),
        ...(unwoken === null ? [] : [problem("session-not-woken", unwoken, item)]),
      ],
      sessions: report.sessions.map((result) => ({ ...result, item, task: id })),
      warnings: warnings.map((warning) => ({ ...warning, subject: item })),
    };
  } catch (error) {
    return failed(errorMessage(error));
  }
}

/** The directories of ADDRESS that HARNESS can ask to trust. */
function trustDirectories(sessionList: SessionList, address: string, harness: Harness): string[] {
  const { cwd } = roleEntry(sessionList, address);
  return {
    claude: [sessionList.root, cwd],
    codex: codexDirectories(sessionList, address),
    grok: [cwd],
    vibe: [cwd],
    pi: [cwd],
    "pi-roam": [],
  }[harness];
}

/** Start the server that the sessions of HARNESS run in, unless it runs. */
function startServer(
  ports: Ports,
  settings: SessionSettings,
  sessionList: SessionList,
  harness: Harness,
  env: Env,
): void {
  if (harness === "codex") {
    codexSocket(sessionList);
    (ports.codexServerStart ?? startCodexServer)(env);
  }
  if (harness === "pi-roam") {
    (ports.piRoamStart ?? startPiRoam)(settings["pi-roam"].server, env);
  }
}

/**
 * Start the server of each of HARNESSES and make its trust. One whose server fails is unserved, or
 * fails the start when --harness names it.
 */
async function serveHarnesses(
  ports: Ports,
  settings: WorkspaceSettings,
  request: StartRequest,
  before: SessionList,
  harnesses: Harness[],
  directoriesOf: (harness: Harness) => string[],
): Promise<{ trusts: Map<Harness, Trust>; unserved: Map<Harness, string> }> {
  const env = ports.env ?? process.env;
  /** REQUEST as a command line gives it, which has no names of sessions. */
  const askedOf = (harness: Harness) => {
    const named = request.names.map((name) => sessionEntry(before, name));
    const own = named.filter((session) => session.harness === harness);
    return named.length
      ? { ...request, addresses: own.map(({ address }) => address), harness }
      : request;
  };
  const ask = "ask" in ports ? ports.ask : terminalQuestion();
  const trusts = new Map<Harness, Trust>();
  const unserved = new Map<Harness, string>();
  for (const harness of harnesses) {
    const { trustedParents } = settings;
    const directories = directoriesOf(harness);
    const trust = new Trust(ask, ports, askedOf(harness), harness, directories, trustedParents);
    trusts.set(harness, trust);
    try {
      startServer(ports, settings, before, harness, env);
    } catch (error) {
      if (request.harness !== undefined) {
        throw error;
      }
      // The sessions of the other harnesses still start.
      unserved.set(harness, errorMessage(error));
      continue;
    }
    if (harness === "codex") {
      // eslint-disable-next-line no-await-in-loop
      trust.narrow(await untrustedByCodex(ports, before, [...new Set(directories)]));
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
      .flatMap((session) => unsentProblems(session, session.startupMessage)),
    ...report
      .filter(({ regroup }) => regroup?.action === "failed")
      .map((session) =>
        problem("regroup-failed", String(session.regroup?.reason), sessionLabel(session)),
      ),
    ...unverifiedGroupProblems(
      // A Codex session that ran before, and whose turn keeps it from its group, is not this
      // start's.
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
  check: SessionCheckReport,
  sessions: SessionEntry[],
  added: Set<string>,
  trusts: Map<Harness, Trust>,
  unserved: Map<Harness, string>,
): Promise<StartResult[]> {
  const launched: StartResult[] = [];
  for (const { address, harness, name } of sessions) {
    const reason = unserved.get(harness);
    launched.push(
      reason === undefined
        ? // eslint-disable-next-line no-await-in-loop
          await startSession(context, check, name, added.has(name), trusts.get(harness)!)
        : { name, address, harness, created: false, state: "blocked", reason },
    );
  }
  return launched;
}

/** Start the runner of ROOT, or keep it. Null when the workspace does not manage it. */
export const startRunnerOf = (
  { dk, env = process.env }: Ports,
  root: string,
  { deliveryManaged, deliveryNotify }: WorkspaceSettings,
): RunnerResult | null =>
  deliveryManaged
    ? startManagedRunner({ dk: dk ?? workspaceDk(root), env }, root, deliveryNotify)
    : null;

/** Resume the wakes once every one of the sessions NAMES is verified. */
async function resumeWakes(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  names: string[],
): Promise<{ wakes: Json; problems: Problem[] }> {
  try {
    const ready = (session: Session) =>
      session.state === "live" && unappliedSetting(settings, session) === null;
    if (!observeSessions(ports.coordination.sessionList(), settings, ports, names).every(ready)) {
      throw new Error("Could not verify that every started session is live");
    }
    await ports.coordination.setWakesPaused(false);
    return { wakes: { paused: false, resumed: true }, problems: [] };
  } catch (error) {
    const reason = errorMessage(error);
    return {
      wakes: { paused: true, resumed: false, reason },
      problems: [
        problem("wakes-not-resumed", `not resumed: ${reason}. Run session start again`, "wakes"),
      ],
    };
  }
}

/**
 * Resume the wakes, which were PAUSED, unless a session or the RUNNER is BLOCKED or one of the
 * sessions NAMES is not verified.
 */
export async function settleWakes(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  {
    blocked,
    names,
    paused,
    runner,
  }: { blocked: boolean; names: string[]; paused: boolean; runner: RunnerResult | null },
): Promise<{ wakes: Json; problems: Problem[] }> {
  if (!paused) {
    return { wakes: { paused, resumed: false }, problems: [] };
  }
  if (blocked || runner?.action === "blocked") {
    const message =
      "still paused, so messages wake no session. Fix the other problems, then run session start again";
    return {
      wakes: { paused, resumed: false },
      problems: [problem("wakes-not-resumed", message, "wakes")],
    };
  }
  return resumeWakes(ports, root, settings, names);
}

/**
 * SETTINGS with the model and effort that REQUEST chooses for the sessions it creates. Refuses a
 * choice when roles, FILLED, already have a session of the harness, which keeps its own, unless it never
 * opened. The repeated start of a work item is no refusal: it goes on with its session.
 */
function createdSettings(
  settings: WorkspaceSettings,
  { choice = {}, harness, work }: StartRequest,
  filled: string[],
): WorkspaceSettings {
  if (harness === undefined || Object.keys(choice).length === 0) {
    return settings;
  }
  if (filled.length > 0 && work === undefined) {
    const labels = filled.map((address) => sessionLabel({ address, harness })).join(", ");
    throw new Refusal(
      "session-exists",
      `--model and --effort are for new sessions, and ${labels} exists. ` +
        "Its conversation keeps its own: change them inside the session",
    );
  }
  return { ...settings, [harness]: { ...settings[harness], ...choice } };
}

/** Whether REQUEST gives work to a one-off session of its own. */
const startsOneOff = ({ task, work }: StartRequest): boolean =>
  task !== undefined || work !== undefined;

/** SESSION-LIST with the address of the one-off session that REQUEST starts, as another of its role. */
function withOneOff(sessionList: SessionList, request: StartRequest): SessionList {
  const address = request.addresses[0]!;
  // A repeated start of a work item finds its session.
  if (!startsOneOff(request) || Object.hasOwn(sessionList.roles, address)) {
    return sessionList;
  }
  const role = roleEntry(sessionList, roleOf(address));
  const base = oneOffBase(role.base, splitAddress(address).oneOff!);
  const entry = { ...role, address, base, sessions: [] };
  return { ...sessionList, roles: { ...sessionList.roles, [address]: entry } };
}

/** What REQUEST starts by the session list of now, or its refusal. It changes nothing. */
function startPlan(ports: Ports, settings: WorkspaceSettings, request: StartRequest) {
  const before = withOneOff(ports.coordination.sessionList(), request);
  const roles = namedRoles(before, request).map(({ address }) => address);
  const filled = selectedRoles(before, request).map(({ address }) => address);
  // The address of a one-off session has only those that were started there.
  const lacking = roles.filter(
    (address) => !filled.includes(address) && (startsOneOff(request) || !isOneOff(address)),
  );
  assertNotifyAddresses(before, settings.deliveryNotify);
  const select = (sessionList: SessionList) =>
    startableSessions(ports, sessionList, settings, request).map((name) =>
      sessionEntry(sessionList, name),
    );
  const existing = select(before);
  const context = sessionContext(ports, settings, before);
  // A Grok or Vibe session that never opened its conversation has no model to keep.
  const unopened = existing.filter(
    ({ conversation, harness, name }) =>
      (harness === "grok" ? grokExists : harness === "vibe" ? vibeExists : null)?.(
        ports.env ?? process.env,
        conversation,
      ) === false &&
      (context.observe(name)?.state !== "live" || failedLaunch(context, name, true)),
  );
  const kept = filled.filter((address) => !unopened.some((entry) => entry.address === address));
  const created = createdSettings(settings, request, kept);
  if (!selectedSessions(before, request).length && !lacking.length) {
    throw new Error(
      "The selected roles have no session. Create one in each with --harness HARNESS",
    );
  }
  // With a harness, each role can get a session of it. Else only the roles' own ones count.
  const members: { address: string; harness: Harness }[] =
    request.harness === undefined
      ? existing
      : roles.map((address) => ({ address, harness: request.harness! }));
  const directoriesOf = (harness: Harness) =>
    members
      .filter((member) => member.harness === harness)
      .flatMap(({ address }) => trustDirectories(before, address, harness));
  const harnesses = [...new Set(members.map(({ harness }) => harness))];
  Trust.assertUsed(request.trust, harnesses.flatMap(directoriesOf));
  return { before, created, directoriesOf, existing, harnesses, lacking, roles, select };
}

/** As startPlan, once each stopped Vibe session has the conversation that its last `/clear` started. */
function clearedPlan(ports: Ports, settings: WorkspaceSettings, request: StartRequest) {
  const found = startPlan(ports, settings, request);
  const names = found.existing.filter(({ harness }) => harness === "vibe").map(({ name }) => name);
  const stopped = observeSessions(found.before, settings, ports, names).filter(isStopped);
  return ports.coordination.followClears(stopped.map(({ name }) => name))
    ? startPlan(ports, settings, request)
    : found;
}

/**
 * As runStart, under the lifecycle lock of the caller. It is also the recovery after a crash, so it
 * relies on no record of an earlier process.
 */
export async function startSessions(
  ports: Ports,
  settings: WorkspaceSettings,
  request: StartRequest,
  launchReason: MessageReason = "start",
): Promise<LifecycleReport<StartResult>> {
  const { coordination } = ports;
  const { root } = request;
  // Only a start of the whole workspace manages the runner.
  const whole = !request.addresses.length && !request.names.length;
  // Read under the lock, so that two starts do not both add a session.
  const { before, created, directoriesOf, harnesses, lacking, roles, select } = clearedPlan(
    ports,
    settings,
    request,
  );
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
      : await fillRoles(
          ports,
          before,
          lacking,
          request.harness,
          trusts.get(request.harness)!,
          created,
        );
  const sessionList = added.size ? coordination.sessionList() : before;
  pruneConversations(sessionList);
  pruneTasks(sessionList);
  const context = sessionContext(ports, created, sessionList, launchReason);
  if (request.harness === "claude" && request.choice?.effort !== undefined) {
    for (const name of added) {
      const { conversation } = sessionEntry(sessionList, name);
      keepEffort(context.stateDir, conversation, request.choice.effort);
    }
  }
  // Again, because only a server that runs tells which of its sessions are archived.
  const sessions = select(sessionList);
  const names = sessions.map(({ name }) => name);
  const check = await coordination.sessionCheck(roles);
  const launched = await launchSessions(context, check, sessions, added, trusts, unserved);
  const verified = await settleClaude(context, launched, trusts);
  const runner = whole ? startRunnerOf(ports, root, settings) : null;
  // After the launches and the runner, because a scheduled regroup waits a bounded time for the
  // lock.
  const report = verified.map((result) => scheduleBusy(context, result));
  const change =
    request.lead === true && request.harness !== undefined
      ? await changeLeads(
          ports,
          roles.filter((address) => !isOneOff(address)),
          request.harness,
          report,
        )
      : null;
  const led = change?.leads.length
    ? sessionContext(ports, settings, coordination.sessionList(), launchReason)
    : context;
  const problems = [
    ...startProblems(report, notCreated, runner),
    ...(change?.problems ?? []),
    ...(await tellSessions(led, roles, check)),
    ...(await unconnectedProblems(
      ports,
      report
        .filter(({ state }) => state === "live")
        .flatMap(({ name }) => observeCurrent(led, name) ?? []),
    )),
  ];
  let wakes: Json | null = null;
  // A restart resumes them itself, after its last session.
  if (launchReason !== "restart") {
    const blocked = notCreated.length > 0 || report.some(({ state }) => state === "blocked");
    const paused = wakesWerePaused;
    const settled = await settleWakes(ports, root, settings, { blocked, names, paused, runner });
    ({ wakes } = settled);
    problems.push(...settled.problems);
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
