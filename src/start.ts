import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { ESTABLISH_TIMEOUT_MS, MOVE_STEP_TIMEOUT_MS, moveSession } from "./claude-grouping.ts";
import {
  CHANNEL_SERVER,
  ClaudePane,
  FrontendExited,
  type PanePorts,
  StepFailed,
  TYPED_TIMEOUT_MS,
} from "./claude-pane.ts";
import { codexThreadName } from "./codex-thread-name.ts";
import { EXIT_OK, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  errorMessage,
  exactFreshTargetBinding,
  readRoleList,
  resolveRequest,
  roleCheckBlock,
  roleEntry,
  selectedRoles,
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
import { classifyPane, PROMPT_REASONS } from "./frontend-stop.ts";
import {
  finishTarget,
  type HeldResult,
  strandedTarget,
  undeliveredProblems,
} from "./held-target.ts";
import { BUNDLED_SKILLS, type SkillSync, startSkillSync } from "./managed-skills.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import {
  CODEX_NOT_IDLE,
  groupingFor,
  groupingPorts,
  recordRegroup,
  scheduleRegroup,
} from "./session-grouping.ts";
import { observeRegisteredSessions, runTmux } from "./session-observation.ts";
import { modeMatches, remoteMatches, reportedSession } from "./session-plan.ts";
import {
  instructMoved,
  LaunchRefused,
  launchSessions,
  resumeLock,
  unsentProblem,
  unverifiedGroupProblems,
} from "./sessions.ts";
import type {
  CodexThreadNamePort,
  DkPort,
  Env,
  Group,
  Json,
  LastRegroup,
  Layout,
  NameStatus,
  Orientation,
  Ports,
  Regrouped,
  Request,
  ResolvedRequest,
  RoleList,
  Session,
  StartupInstructions,
  WakeControl,
  WorkspaceSettings,
} from "./types.ts";
import { withWorkspaceLifecycle, workspaceWakeControl } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

export function runnerRunning(status: RunnerStatus): boolean {
  return status.runnerLockHeld || status.loopLockHeld;
}

export function verifyStarted(status: RunnerStatus, expectedPid: number | undefined): string[] {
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

export { classifyPane };

export interface PromptItem {
  role: string;
  pane: string;
  channel?: string | undefined;
  confirmed?: boolean;
  done?: boolean;
  blocked?: string;
  result?: string;
}

function promptStep(ports: PanePorts, item: PromptItem): PromptItem {
  let text;
  try {
    text = ports.tmux(["capture-pane", "-p", "-t", item.pane]);
  } catch {
    return { ...item, done: true, blocked: "Launched pane is unavailable" };
  }
  const kind = classifyPane(text, item.channel);
  if (item.confirmed) {
    return kind === "channels" ? item : { ...item, done: true, result: "channel prompt confirmed" };
  }
  if (kind === "channels") {
    ports.tmux(["send-keys", "-t", item.pane, "Enter"]);
    return { ...item, confirmed: true };
  }
  return kind === "none" ? item : { ...item, done: true, blocked: PROMPT_REASONS[kind] };
}

export async function confirmChannelPrompts(
  ports: PanePorts,
  timeoutMs: number,
  items: PromptItem[],
): Promise<PromptItem[]> {
  const deadline = ports.now() + timeoutMs;
  let pending = items.map((item) => ({ ...item }));
  const finished = [];
  while (pending.length) {
    pending = pending.map((item) => promptStep(ports, item));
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

export interface RoleResult {
  role: string;
  harness?: string;
  state: string | undefined;
  action?: string | undefined;
  pane?: string | undefined;
  reason?: string;
  problemCode?: ProblemCode | undefined;
  /** The directory a Claude session launched in before moving to its checkout. */
  launchCwd?: string;
  launchReason?: string;
  /** The group of a launched Claude session. */
  group?: Group;
  /** A turn kept the session from being regrouped. */
  busy?: true;
  regroup?: LastRegroup;
  roleCheck?: unknown;
  prompt?: string | undefined;
  conversation?: string | null;
  registered?: boolean;
  /** The Codex thread name outcome: `set`, `unchanged` or `failed` with `nameReason`. */
  nameStatus?: NameStatus | "failed";
  nameReason?: string;
  hookReason?: string;
  groupingStatus?: Session["groupingStatus"];
  groupingReason?: string;
  instructions?: StartupInstructions | null;
  orientation?: Orientation;
  initialPrompt?: "requested";
  handoffPrompt?: HeldResult["handoffPrompt"] | undefined;
}

/** The actions after which a session runs: launched, kept, or kept with repaired markers. */
const RUNNING_ACTIONS = ["launch-requested", "preserved", "markers-repaired"];

/**
 * Name a Codex session's thread with its title. A failure never blocks the launch: it is
 * reported in the role's result and as a problem.
 */
async function nameThread(
  name: CodexThreadNamePort,
  socket: string | null,
  session: Session,
): Promise<Pick<RoleResult, "nameStatus" | "nameReason">> {
  if (
    session.harness !== "codex" ||
    !session.id ||
    !session.title ||
    !RUNNING_ACTIONS.includes(session.action ?? "")
  ) {
    return {};
  }
  if (socket === null) {
    return { nameStatus: "failed", nameReason: "role list reports no Codex control socket" };
  }
  try {
    return { nameStatus: await name(socket, session.id, session.title) };
  } catch (error) {
    return { nameStatus: "failed", nameReason: errorMessage(error) };
  }
}

type LaunchOptions = Pick<ResolvedRequest, "handoff" | "newConversation">;

// Launch one role's session in its working directory with every start port. Without a handoff,
// Coordination Kit's role check must pass or confirm an exact saved Vibe binding.
export async function launchRole(
  ports: Ports & { launchSessions: NonNullable<Ports["launchSessions"]> },
  roleList: RoleList,
  options: LaunchOptions,
  role: string,
): Promise<RoleResult> {
  const { revision, root } = roleList;
  if (!options.handoff || options.handoff.state === "completed") {
    const entry = roleEntry(roleList, role);
    const mistralResume =
      !options.handoff && entry.harness === "mistral" && entry.conversations.mistral
        ? { revision, conversation: entry.conversations.mistral }
        : undefined;
    const block = roleCheckBlock(ports, root, role, mistralResume);
    if (block) {
      return { role, state: "blocked", ...block };
    }
  }
  let session: Session | undefined;
  try {
    [session] = await ports.launchSessions(
      ports,
      {
        command: "start",
        addresses: [role],
        all: false,
        root,
        handoff: options.handoff,
        send: false,
        newConversation: options.newConversation,
      },
      revision,
    );
    if (session === undefined) {
      throw new Error(`${role}: no session launched`);
    }
  } catch (error) {
    return {
      role,
      state: "blocked",
      reason: errorMessage(error),
      ...(error instanceof LaunchRefused && error.problemCode
        ? { problemCode: error.problemCode }
        : {}),
    };
  }
  const state = session.observedState ?? session.state;
  return {
    role,
    harness: session.harness,
    state,
    action: session.action,
    pane: session.pane,
    ...(state !== "live" && session.reason ? { reason: session.reason } : {}),
    ...(state === "blocked" && !session.reason ? { reason: UNEXPLAINED } : {}),
    ...(session.launchCwd ? { launchCwd: session.launchCwd } : {}),
    ...(session.launchReason ? { launchReason: session.launchReason } : {}),
    ...((session.launchCwd || session.remoteControl) &&
    session.action === "launch-requested" &&
    session.orientation &&
    !options.handoff
      ? { orientation: session.orientation }
      : {}),
    ...(session.hookReason ? { hookReason: session.hookReason } : {}),
    ...(session.groupingStatus ? { groupingStatus: session.groupingStatus } : {}),
    ...(session.groupingReason ? { groupingReason: session.groupingReason } : {}),
    ...(session.initialPrompt ? { initialPrompt: session.initialPrompt } : {}),
    ...(session.harness === "mistral"
      ? {
          ...(session.instructions !== undefined ? { instructions: session.instructions } : {}),
          ...(session.orientation ? { orientation: session.orientation } : {}),
        }
      : {}),
    ...(session.registered !== undefined
      ? { conversation: session.id, registered: session.registered }
      : {}),
    ...(await nameThread(
      ports.codexThreadName ?? codexThreadName,
      roleList.codexControlSocket,
      session,
    )),
  };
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

/**
 * The JSON report of start and stop: {schema, sessions, runner, wakes, problems, warnings}, and
 * for start the managed skill sync as skillSync. The runner is null when the command left the
 * workspace's Delivery Kit runner alone, and wakes is null when stop left the wake pause alone.
 */
export function formatReport(
  sessions: unknown[],
  runner: RunnerResult | null,
  wakes: Json | null,
  problems: Problem[],
  skillSync?: SkillSync | null,
): string {
  return JSON.stringify(
    {
      schema: 2,
      sessions: sessions.map(reportedSession),
      runner,
      wakes,
      ...(skillSync === undefined ? {} : { skillSync }),
      problems,
      warnings: [],
    },
    null,
    2,
  );
}

/** The reason of a blocked session that has no other. */
const UNEXPLAINED = "The session could not be verified. Inspect its pane";

/** A problem for each blocked session and a blocked runner, as start and stop report them. */
export function blockedProblems(
  sessions: {
    role: string;
    state?: string | undefined;
    reason?: string | undefined;
    problemCode?: ProblemCode | undefined;
  }[],
  runner: RunnerResult | null,
): Problem[] {
  return [
    ...sessions
      .filter((session) => session.state === "blocked")
      .map((session) =>
        problem(
          session.problemCode ?? "session-blocked",
          `${session.role}: ${session.reason ?? UNEXPLAINED}`,
          session.role,
        ),
      ),
    ...(runner?.action === "blocked"
      ? [problem("runner-blocked", `runner: ${String(runner.reason)}`)]
      : []),
  ];
}

/** Each Codex thread start could not name, which blocks nothing. */
function threadNameProblems(roles: RoleResult[]): Problem[] {
  return roles
    .filter((result) => result.nameStatus === "failed")
    .map((result) =>
      problem(
        "codex-thread-name-failed",
        `${result.role}: Codex thread name not set: ${result.nameReason}`,
        result.role,
      ),
    );
}

function mergePrompts(roles: RoleResult[], prompts: PromptItem[]): RoleResult[] {
  return roles.map((role) => {
    const prompt = prompts.find((item) => item.role === role.role);
    if (!prompt) {
      return role;
    }
    return prompt.blocked
      ? { ...role, state: "blocked", reason: prompt.blocked }
      : { ...role, prompt: prompt.result };
  });
}

/** How long start waits for a prompt it can type in. */
const READY_TIMEOUT_MS = 30000;
/** The longest wait between the launch prompt and the checkout. */
export const MOVE_TIMEOUT_MS =
  ESTABLISH_TIMEOUT_MS + READY_TIMEOUT_MS + TYPED_TIMEOUT_MS + MOVE_STEP_TIMEOUT_MS;

/**
 * Verify the group of each launched session, move it to its checkout, and then send it its startup
 * instructions. The group is the repository of the directory in which the session registers, so it
 * comes before the move. Sessions proceed independently. FRESH is whether the launch created the
 * conversations.
 *
 * A held target of HANDOFF gets no instructions: its launch settings deliver its prompt. A session
 * that does not arrive is blocked and preserved. One whose group is not verified still moves.
 */
export function reachCheckouts(
  ports: PanePorts & Ports,
  roleList: RoleList,
  settings: WorkspaceSettings,
  roles: RoleResult[],
  handoff: ResolvedRequest["handoff"],
  fresh: boolean,
): Promise<RoleResult[]> {
  return Promise.all(
    roles.map((role) => reachCheckout(ports, roleList, settings, role, handoff, fresh)),
  );
}

async function reachCheckout(
  ports: PanePorts & Ports,
  roleList: RoleList,
  settings: WorkspaceSettings,
  role: RoleResult,
  handoff: ResolvedRequest["handoff"],
  fresh: boolean,
): Promise<RoleResult> {
  const { cwd } = roleEntry(roleList, role.role);
  const target = handoff
    ? {
        harness: handoff.to,
        fresh: role.conversation ? { [role.role]: role.conversation } : {},
      }
    : {};
  const observe = () =>
    observeRegisteredSessions(roleList, settings, ports, undefined, target).find(
      (session) => session.role === role.role,
    );
  const pane = new ClaudePane(ports, String(role.pane), CHANNEL_SERVER, observe);
  let established: Regrouped | undefined;
  try {
    const session = await pane.until(READY_TIMEOUT_MS, () =>
      pane.directory() === null ? null : pane.session,
    );
    if (!session) {
      throw new StepFailed("The session could not be verified");
    }
    const context = {
      ports,
      settings,
      roleList,
      stateDir: workspaceLayout(roleList).stateDir,
      observe,
      current: () => roleList,
    };
    established = await groupingFor("claude").establish(context, session, fresh);
    await moveSession(pane, cwd, READY_TIMEOUT_MS, false);
  } catch (error) {
    const exited = error instanceof FrontendExited;
    return {
      ...role,
      ...(established ? { group: established.group } : {}),
      ...(established?.busy ? { busy: true } : {}),
      state: "blocked",
      problemCode:
        exited && role.launchCwd
          ? "checkout-not-reached"
          : (pane.session?.problemCode ?? "session-blocked"),
      reason: [
        exited
          ? `Frontend exited before it ${role.launchCwd ? "reached its checkout" : "was ready"}`
          : pane.session?.reason,
        exited ? "" : errorMessage(error),
      ]
        .filter(Boolean)
        .join(". "),
    };
  }
  const launched = { ...role };
  delete launched.reason;
  const moved: RoleResult = {
    ...launched,
    group: established.group,
    ...(established.busy ? { busy: true } : {}),
    state: "live",
  };
  if (handoff) {
    return moved;
  }
  const orientation = await instructMoved(ports, roleList, role.role, role.orientation);
  return { ...moved, orientation };
}

/** Whether a Codex conversation kept its earlier directory because it was not idle at its launch. */
const deferred = ({ action, groupingStatus }: RoleResult): boolean =>
  action === "launch-requested" && groupingStatus === "deferred";

/** Schedule the regroup of each session that a turn kept from it. A failure leaves it to the user. */
function scheduleBusy(ports: PanePorts, roleList: RoleList, roles: RoleResult[]): RoleResult[] {
  const { root, stateDir } = workspaceLayout(roleList);
  return roles.map((result) => {
    const { conversations, harness } = roleEntry(roleList, result.role);
    const id = conversations[harness];
    if (!(result.busy || deferred(result)) || id === null) {
      return result;
    }
    const regroup: LastRegroup = {
      at: new Date(ports.now()).toISOString(),
      action: "scheduled",
      reason: result.busy ? "The session was busy during start" : CODEX_NOT_IDLE,
    };
    try {
      scheduleRegroup(ports.tmux, root, result.role);
      recordRegroup(stateDir, id, regroup);
      return { ...result, regroup };
    } catch {
      return result;
    }
  });
}

/** Each launched Claude session that is live without its startup instructions, which blocks nothing. */
function unsentProblems(roles: RoleResult[]): Problem[] {
  return roles
    .filter(
      ({ harness, orientation, state }) =>
        harness === "claude" &&
        state === "live" &&
        orientation !== undefined &&
        ["not-sent", "unavailable"].includes(orientation.state),
    )
    .map(({ orientation, role }) => unsentProblem(role, orientation));
}

type StartPorts = Ports &
  Required<
    Pick<Ports, "env" | "launchSessions" | "now" | "output" | "readFile" | "sleep" | "tmux">
  >;

function defaultPorts(): StartPorts {
  return {
    readFile: readFileSync,
    launchSessions,
    tmux: runTmux,
    sleep: (ms) => delay(ms),
    now: () => Date.now(),
    env: process.env,
    output: console.log,
  };
}

export async function main(
  overrides: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const options = parseCommand(["start", ...argv]);
  if (options.help) {
    (overrides.output ?? console.log)(helpText("start"));
    return EXIT_OK;
  }
  return runStart(overrides, options);
}

/** Run a parsed `start` and return its exit code. */
export async function runStart(overrides: Ports, options: Request): Promise<number> {
  const ports: StartPorts = { ...defaultPorts(), ...overrides } as StartPorts;
  const root = workspaceRoot(ports.env, options);
  const workspaceSettings = readWorkspaceSettings(root, ports.readFile);
  const roleList = readRoleList(ports, root);
  const request = resolveRequest(ports, root, options);
  const layout = workspaceLayout(roleList);
  const wake = workspaceWakeControl(root, ports);
  return withWorkspaceLifecycle(layout, () =>
    startWorkspace(ports, root, layout, request, wake, roleList, workspaceSettings),
  );
}

async function startWorkspace(
  ports: StartPorts,
  root: string,
  layout: Layout,
  options: ResolvedRequest,
  wake: WakeControl,
  roleList: RoleList,
  settings: WorkspaceSettings,
): Promise<number> {
  const { deliveryManaged, deliveryNotify } = settings;
  const roles = selectedRoles(roleList, options);
  assertNotifyAddresses(roleList, deliveryNotify);
  const wakesWerePaused = wake.paused?.() === true;
  // A failed skill sync launches nothing.
  const synced = startSkillSync(BUNDLED_SKILLS, roleList.root);
  if (synced.problem) {
    const wakes = { paused: wakesWerePaused, resumed: false };
    ports.output(formatReport([], null, wakes, [synced.problem], null));
    return 1;
  }
  // Only start --all manages the runner and resumes wakes; --all excludes --handoff.
  const manageRunner = deliveryManaged && options.all;
  const roleResults: RoleResult[] = [];
  const pendingFreshTargets: RoleResult[] = [];
  let confirmedRoleList = roleList;
  const refreshFreshTargets = () => {
    if (!pendingFreshTargets.length) {
      return;
    }
    let current: RoleList;
    try {
      current = readRoleList(ports, root);
    } catch {
      return;
    }
    if (current.revision === confirmedRoleList.revision) {
      return;
    }
    const exact = pendingFreshTargets.find(
      (result) =>
        (result.harness === "claude" || result.harness === "mistral") &&
        typeof result.conversation === "string" &&
        exactFreshTargetBinding(
          confirmedRoleList,
          current,
          result.role,
          result.harness,
          result.conversation,
        ),
    );
    if (exact) {
      confirmedRoleList = current;
      exact.registered = true;
      pendingFreshTargets.splice(pendingFreshTargets.indexOf(exact), 1);
    }
  };
  const held = options.handoff?.state === "completed" ? null : options.handoff;
  const stranded: NonNullable<ReturnType<typeof strandedTarget>>[] = [];
  for (const role of roles) {
    refreshFreshTargets();
    // Such a target is finished rather than launched. --new asks for another one instead.
    const target =
      held?.to === "claude" && !options.newConversation
        ? strandedTarget(ports, confirmedRoleList, settings, held, role)
        : null;
    if (target) {
      stranded.push(target);
      roleResults.push({ role, harness: "claude", state: "blocked" });
      continue;
    }
    const entry = roleEntry(confirmedRoleList, role);
    const harness = options.handoff?.to ?? entry.harness;
    // start --all skips roles that Coordination Kit has not bound.
    if (options.all && entry.conversations[harness] === null) {
      roleResults.push({ role, harness, state: "unbound", action: "none" });
    } else {
      // eslint-disable-next-line no-await-in-loop
      const result = await launchRole(ports, confirmedRoleList, options, role);
      roleResults.push(result);
      if (
        options.newConversation &&
        (options.handoff?.to === "claude" || options.handoff?.to === "mistral") &&
        result.conversation
      ) {
        pendingFreshTargets.push(result);
        refreshFreshTargets();
      }
    }
  }
  const channel = CHANNEL_SERVER;
  const launched = roleResults
    .filter(
      (r): r is RoleResult & { pane: string } =>
        r.action === "launch-requested" && r.harness === "claude" && Boolean(r.pane),
    )
    .map((item) => ({ ...item, channel }));
  const prompts = await confirmChannelPrompts(ports, 60000, launched);
  const prompted = mergePrompts(roleResults, prompts);
  const moved = await reachCheckouts(
    ports,
    confirmedRoleList,
    settings,
    prompted.filter(
      (result) =>
        (result.launchCwd || (settings.claude.remoteControl && result.harness === "claude")) &&
        result.action === "launch-requested" &&
        result.prompt !== undefined,
    ),
    options.handoff,
    options.newConversation,
  );
  const finished: RoleResult[] = held
    ? await Promise.all(
        stranded.map((target) =>
          finishTarget(
            { ...ports, ...groupingPorts(ports) },
            confirmedRoleList,
            settings,
            held,
            target,
          ),
        ),
      )
    : [];
  const settled = prompted.map(
    (result) =>
      [...moved, ...finished].find((candidate) => candidate.role === result.role) ?? result,
  );
  const runnerPorts: RunnerPorts = {
    dk: ports.dk ?? workspaceDk(root),
    env: ports.env,
  };
  const runner = manageRunner ? reconcileRunner(runnerPorts, root, deliveryNotify) : null;
  // Last, because a scheduled regroup waits only a bounded time for the locks of start. A held
  // handoff target is not its role's session yet.
  const report = held ? settled : scheduleBusy(ports, confirmedRoleList, settled);
  const problems = [
    ...blockedProblems(report, runner),
    ...unsentProblems(report),
    ...undeliveredProblems(held, report),
    ...unverifiedGroupProblems(
      // A Codex conversation that is not idle at its launch keeps its earlier directory.
      report.map((result) => {
        const { regroup, role } = result;
        const group: Group | undefined = deferred(result)
          ? { state: "unverified", directory: null, reason: CODEX_NOT_IDLE }
          : result.group;
        return { role, ...(group ? { group } : {}), ...(regroup ? { regroup } : {}) };
      }),
      held !== null,
    ),
    ...threadNameProblems(report),
    ...report
      .filter((result) => result.groupingStatus === "failed")
      .map((result) =>
        problem(
          "codex-thread-grouping-failed",
          `${result.role}: ${result.groupingReason}`,
          result.role,
        ),
      ),
    ...report
      .filter((result) => result.hookReason)
      .map((result) =>
        problem(
          "codex-pane-hook-failed",
          `${result.role}: Codex title hook not installed: ${result.hookReason}`,
          result.role,
        ),
      ),
  ];
  const finish = (wakes: Json, code: number) => {
    ports.output(formatReport(report, runner, wakes, problems, synced.skillSync));
    return code;
  };
  const blocked = report.some((r) => r.state === "blocked") || runner?.action === "blocked";
  const failed = problems.length > 0;
  if (wakesWerePaused && options.all && !blocked) {
    try {
      await resumeLock(resolve(layout.stateDir, "session-resume.lock"), async () => {
        const current = readRoleList(ports, root);
        if (current.revision !== roleList.revision) {
          throw new Error("Registry changed; retry start");
        }
        const sessions = observeRegisteredSessions(current, settings, ports);
        if (
          sessions.some(
            (session) =>
              session.state !== "unbound" &&
              (session.state !== "live" ||
                !remoteMatches(settings, session) ||
                !modeMatches(settings, session)),
          )
        ) {
          throw new Error("Could not verify every registered session is live");
        }
        if (runner) {
          const env = runnerEnv(runnerPorts.env);
          const status = runnerStatus(runnerPorts, root, env);
          if (verifyStarted(status, runner.pid).length) {
            throw new Error("Could not verify the Delivery Kit runner");
          }
        }
        if (readRoleList(ports, root).revision !== roleList.revision) {
          throw new Error("Registry changed; retry start");
        }
        await wake.set!(false);
      });
    } catch (error) {
      const reason = errorMessage(error);
      problems.push(problem("wakes-not-resumed", `wakes not resumed: ${reason}`));
      return finish({ paused: true, resumed: false, reason }, 1);
    }
    return finish({ paused: false, resumed: true }, failed ? 1 : 0);
  }
  return finish({ paused: wakesWerePaused, resumed: false }, failed ? 1 : 0);
}
