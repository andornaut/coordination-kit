// `session start`: resume the sessions of the selected roles, and with --harness also create the
// missing ones. A start of the whole workspace also starts a managed Delivery Kit runner. Paused
// wakes resume once every started session and the runner are verified.
import { randomUUID } from "node:crypto";

import { sessionArgs, sessionLabel } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import { CONVERSATION_ID_PATTERN, type Json } from "../../core/validate.ts";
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
  LeadChange,
  SessionCheckReport,
  SessionEntry,
  SessionList,
  Work,
} from "../coordination.ts";
import {
  assertNotifyAddresses,
  type RunnerPorts,
  type RunnerResult,
  runnerVerified,
  startManagedRunner,
  workspaceDk,
} from "../delivery/deliveryRunner.ts";
import { type MessageReason, sessionsChanged } from "../instructions/startupMessage.ts";
import { piRoam, roamProject, setRoamDefaults, startPiRoam } from "../pi/roam.ts";
import { settlePi } from "../pi/start.ts";
import { type Problem, problem, type ProblemCode, problemCodeOf } from "../problems.ts";
import type { Report } from "../report.ts";
import {
  launchDecision,
  namedRoles,
  roleEntry,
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
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { type SessionContext, sessionContext } from "./context.ts";
import {
  CODEX_NOT_IDLE,
  detachedOutput,
  recordRegroup,
  runDetachedFor,
  unverifiedGroupProblems,
} from "./grouping.ts";
import { launchPlanned, sendInstructions, unsentProblems } from "./launch.ts";
import { blockedProblems, type LifecycleReport, lifecycleReport } from "./lifecycleReport.ts";
import { observeSessions } from "./observation.ts";
import { isStopped, unappliedSetting } from "./plan.ts";
import { pruneConversations } from "./prune.ts";
import { terminalQuestion, Trust } from "./trust.ts";
import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

type Joined = Work & { name: string };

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
  joined: Joined | undefined,
): Promise<StartResult> {
  const entry = sessionEntry(context.sessionList, name);
  const { address, harness } = entry;
  const label = { name, address, harness, created: false };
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
      await trustCodex(context.ports, context.sessionList, address, trust);
    }
    if (harness === "pi") {
      await settlePi(context, name, trust, true);
    }
    session = await launchPlanned(context, {
      create,
      name,
      ...(harness === "pi-roam" && joined !== undefined ? { joined } : {}),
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

type PiRoamStage = "the create request" | "reply validation" | "registry join" | "enable";

/** The manual recovery of an incomplete Pi Roam creation. */
function incompletePiRoam(
  settings: SessionSettings,
  address: string,
  conversation: string | undefined,
  stage: PiRoamStage,
  error: unknown,
): Error {
  const args = sessionArgs({ address, harness: "pi-roam" });
  const subject =
    conversation === undefined ? "Pi Roam creation" : `Deferred Pi Roam session ${conversation}`;
  return new Error(
    `${errorMessage(error)}. ${subject} is incomplete after ${stage}. ` +
      "Automatic later retry is intentionally not attempted. " +
      "Permanently remove the incomplete session from Pi Roam server " +
      `${settings["pi-roam"].server}, clean any registry membership with ` +
      `coordination-kit session remove ${args}, then recreate it with ` +
      `coordination-kit session start ${args}.`,
    { cause: error },
  );
}

/** Add a session of ADDRESS and return its first registry join. */
async function addSession(
  ports: Ports,
  sessionList: SessionList,
  address: string,
  harness: Harness,
  trust: Trust,
  settings: SessionSettings,
): Promise<Joined> {
  let conversation: string = randomUUID();
  if (harness === "codex") {
    const { base } = roleEntry(sessionList, address);
    await trustCodex(ports, sessionList, address, trust);
    conversation = await (ports.codexThreadStart ?? startCodexThread)(
      sessionList.codexControlSocket,
      sessionList.root,
      base,
      settings.codex,
    );
  }
  const join = () => ports.coordination.joinSession({ conversation, address, harness });
  if (harness === "pi-roam") {
    const entry = roleEntry(sessionList, address);
    const ask = (request: RoamRequest) => piRoam(ports, sessionList, settings, request);
    const { effort, model } = settings["pi-roam"];
    let stage: PiRoamStage = "the create request";
    let incomplete: string | undefined;
    try {
      const reply = ask({
        op: "create",
        project: roamProject(sessionList),
        projectFolder: sessionList.root,
        folder: entry.cwd,
        name: entry.base,
        workspaceRoot: sessionList.root,
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { thinking: effort }),
      });
      stage = "reply validation";
      const { deferred, session } = reply;
      if (typeof session !== "string" || !CONVERSATION_ID_PATTERN.test(session)) {
        throw new Error("Pi Roam returned no conversation ID");
      }
      incomplete = session;
      if (deferred !== true) {
        throw new Error("Pi Roam returned an invalid deferred creation reply");
      }
      conversation = session;
      stage = "registry join";
      const joined = await join();
      stage = "enable";
      ask({ op: "enable", session: conversation });
      return joined;
    } catch (error) {
      throw incompletePiRoam(settings, address, incomplete, stage, error);
    }
  }
  return join();
}

/** Add a session of HARNESS to each of ADDRESSES that has none. */
async function fillRoles(
  ports: Ports,
  sessionList: SessionList,
  roles: string[],
  harness: Harness,
  trust: Trust,
  settings: SessionSettings,
): Promise<{ added: Map<string, Joined>; problems: Problem[] }> {
  const added = new Map<string, Joined>();
  const problems: Problem[] = [];
  for (const address of roles) {
    const { sessions } = roleEntry(sessionList, address);
    if (sessions.some((name) => sessionList.sessions[name]?.harness === harness)) {
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const joined = await addSession(ports, sessionList, address, harness, trust, settings);
      added.set(joined.name, joined);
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

/** Start the sessions that REQUEST selects, and create those that its harness lacks. */
export async function runStart(ports: Ports, request: StartRequest): Promise<Report> {
  const settings = readWorkspaceSettings(request.root);
  return lifecycleReport(
    await withWorkspaceLifecycle(workspaceLayout(request), async () => {
      const report = await startSessions(ports, settings, request);
      const sessionList = ports.coordination.sessionList();
      const warnings = setRoamDefaults(ports, sessionList, settings, report.sessions);
      return { ...report, warnings };
    }),
  );
}

/** The directories of ADDRESS that HARNESS can ask to trust. */
function trustDirectories(sessionList: SessionList, address: string, harness: Harness): string[] {
  const { cwd } = roleEntry(sessionList, address);
  return {
    claude: [sessionList.root, cwd],
    codex: codexDirectories(sessionList, address),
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
  added: ReadonlyMap<string, Joined>,
  trusts: Map<Harness, Trust>,
  unserved: Map<Harness, string>,
): Promise<StartResult[]> {
  const launched: StartResult[] = [];
  for (const { address, harness, name } of sessions) {
    const reason = unserved.get(harness);
    launched.push(
      reason === undefined
        ? // eslint-disable-next-line no-await-in-loop
          await startSession(
            context,
            check,
            name,
            added.has(name),
            trusts.get(harness)!,
            harness === "pi-roam" ? added.get(name) : undefined,
          )
        : { name, address, harness, created: false, state: "blocked", reason },
    );
  }
  return launched;
}

const runnerPortsOf = ({ dk, env }: Ports, root: string): RunnerPorts => ({
  dk: dk ?? workspaceDk(root),
  env: env ?? process.env,
});

/** Start the runner of ROOT, or keep it. Null when the workspace does not manage it. */
export const startRunnerOf = (
  ports: Ports,
  root: string,
  { deliveryManaged, deliveryNotify }: WorkspaceSettings,
): RunnerResult | null =>
  deliveryManaged ? startManagedRunner(runnerPortsOf(ports, root), root, deliveryNotify) : null;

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
    if (!observeSessions(ports.coordination.sessionList(), settings, ports, names).every(ready)) {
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
  return resumeWakes(ports, root, settings, names, runner, runnerPortsOf(ports, root));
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
  const before = coordination.sessionList();
  const roles = namedRoles(before, request).map(({ address }) => address);
  assertNotifyAddresses(before, settings.deliveryNotify);
  const select = (sessionList: SessionList) =>
    selectedSessions(sessionList, request).map((name) => sessionEntry(sessionList, name));
  const existing = select(before);
  if (!existing.length && request.harness === undefined) {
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
      ? { added: new Map<string, Joined>(), problems: [] }
      : await fillRoles(
          ports,
          before,
          roles,
          request.harness,
          trusts.get(request.harness)!,
          settings,
        );
  const sessionList = added.size ? coordination.sessionList() : before;
  pruneConversations(sessionList);
  const context = sessionContext(ports, settings, sessionList, launchReason);
  const sessions = added.size ? select(sessionList) : existing;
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
      ? await changeLeads(ports, roles, request.harness, report)
      : null;
  const led = change?.leads.length
    ? sessionContext(ports, settings, coordination.sessionList(), launchReason)
    : context;
  const problems = [
    ...startProblems(report, notCreated, runner),
    ...(change?.problems ?? []),
    ...(await tellSessions(led, roles, check)),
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
