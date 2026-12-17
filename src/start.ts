import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { codexThreadName } from "./codex-thread-name.ts";
import { EXIT_OK, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  errorMessage,
  readRoleList,
  resolveAddresses,
  roleCheckBlock,
  roleEntry,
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
import { ensureWorktree, systemWorktrees, type WorktreeCreation } from "./role-worktree.ts";
import { observeRegisteredSessions, runTmux } from "./session-observation.ts";
import { CHANNEL_SERVER, launchSessions, resumeLock } from "./sessions.ts";
import type {
  CodexThreadNamePort,
  DkPort,
  Env,
  Json,
  Layout,
  NameStatus,
  Ports,
  Request,
  RoleList,
  Session,
  Sleep,
  Tmux,
  WakeControl,
  WorkspaceSettings,
} from "./types.ts";
import { withWorkspaceLifecycle, workspaceWakeControl } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

const OPTION = "1. I am using this for local development";

export function sshAuthSock(uid = process.getuid?.()): string {
  return `/run/user/${uid}/gcr/ssh`;
}

export interface StartRequest extends Request {
  roles: string[];
}

/** Parse `start [ADDRESS...] [options]` arguments, without the command name. */
export function parseStartArgs(argv: string[]): StartRequest {
  const request = parseCommand(["start", ...argv]);
  return { ...request, roles: request.addresses };
}

export const usage = helpText("start");

export function selectRoles(roleList: RoleList, requested: string[]): string[] {
  if (!requested.length) {
    return Object.keys(roleList.roles).sort();
  }
  return resolveAddresses(roleList, requested);
}

// Preparing another harness than the registered one is held preparation only.
export function assertHarness(
  roleList: RoleList,
  harness: string | undefined,
  roles: string[],
  noBrief = false,
): void {
  if (!harness || noBrief) {
    return;
  }
  const effective = (role: string) => roleEntry(roleList, role).harness;
  const others = roles.filter((role) => effective(role) !== harness);
  if (others.length) {
    throw new Error(
      `Registry harness differs from --harness ${harness} for ${others
        .map((role) => `${role} (${effective(role)})`)
        .join(
          ", ",
        )}. Use the registered harness, prepare the other one with --no-brief, or complete a handoff.`,
    );
  }
}

export function runnerRunning(status: RunnerStatus): boolean {
  return status.runner_lock_held || status.loop_lock_held;
}

export function verifyStarted(status: RunnerStatus, expectedPid: number | undefined): string[] {
  const problems = [];
  if (!status.running) {
    problems.push("runner is not running");
  }
  if (!status.runner_lock_held) {
    problems.push("runner lock is not held");
  }
  if (!status.loop_lock_held) {
    problems.push("loop lock is not held");
  }
  if (status.identity_status !== "current") {
    problems.push("runner identity is not current");
  }
  if (status.identity?.pid !== expectedPid) {
    problems.push("runner PID differs from the startup receipt");
  }
  return problems;
}

type PaneKind = "channels" | "other-prompt" | "trust" | "none";

// Classifies captured pane text; only the exact development channel dialog is confirmable.
export function classifyPane(text: string, channel: string | undefined): PaneKind {
  const lines = text.split("\n").map((line) => line.trim());
  if (lines.some((line) => line.includes("Loading development channels"))) {
    const highlighted = lines.some((line) => line === `❯ ${OPTION}`);
    const channels = lines.filter((line) => line.startsWith("Channels:"));
    const exactChannel =
      channel && channels.length === 1 && channels[0] === `Channels: server:${channel}`;
    const pointers = lines.filter((line) => line.includes("❯")).length;
    const draft = lines.some((line) => /^[│|]?\s*>\s*\S/.test(line));
    return highlighted && exactChannel && pointers === 1 && !draft ? "channels" : "other-prompt";
  }
  if (/trust (?:this folder|the files)|Do you trust/i.test(text)) {
    return "trust";
  }
  if (lines.some((line) => /^❯\s*\d+\.\s/.test(line))) {
    return "other-prompt";
  }
  return "none";
}

const PROMPT_REASONS: Partial<Record<PaneKind, string>> = {
  trust: "Directory-trust prompt is waiting for the user",
  "other-prompt": "An unrecognized prompt is waiting for the user",
};

export interface PromptItem {
  role: string;
  pane: string;
  channel?: string | undefined;
  confirmed?: boolean;
  done?: boolean;
  blocked?: string;
  result?: string;
}

interface PromptPorts {
  tmux: Tmux;
  now: () => number;
  sleep: Sleep;
}

function promptStep(ports: PromptPorts, item: PromptItem): PromptItem {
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
  const reason = PROMPT_REASONS[kind];
  if (reason) {
    return { ...item, done: true, blocked: reason };
  }
  return item;
}

export async function confirmChannelPrompts(
  ports: PromptPorts,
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
  roleCheck?: unknown;
  prompt?: string | undefined;
  conversation?: string | null;
  registered?: false;
  worktree?: WorktreeCreation;
  /** The Codex thread name outcome: `set`, `unchanged` or `failed` with `nameReason`. */
  nameStatus?: NameStatus | "failed";
  nameReason?: string;
}

/** The actions after which a session runs: launched, kept, or kept with repaired markers. */
const RUNNING_ACTIONS = ["launch-requested", "preserved", "markers-repaired"];

/**
 * Name a Codex session's thread after its session. A failure never blocks the launch: it is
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
    !session.name ||
    !RUNNING_ACTIONS.includes(session.action ?? "")
  ) {
    return {};
  }
  if (socket === null) {
    return { nameStatus: "failed", nameReason: "role list reports no Codex control socket" };
  }
  try {
    return { nameStatus: await name(socket, session.id, session.name) };
  } catch (error) {
    return { nameStatus: "failed", nameReason: errorMessage(error) };
  }
}

interface LaunchOptions {
  harness: string | undefined;
  noBrief: boolean;
  newConversation: boolean;
  handoffMarker: string | undefined;
}

// Launch one role's session with every start port. A missing role worktree is created first.
// Without --no-brief, Coordination Kit's role check must then pass before the launch.
export async function launchRole(
  ports: Ports & { launchSessions: NonNullable<Ports["launchSessions"]> },
  roleList: RoleList,
  options: LaunchOptions,
  role: string,
): Promise<RoleResult> {
  const { revision, root } = roleList;
  let worktree: WorktreeCreation | null;
  try {
    worktree = ensureWorktree(
      ports.worktrees ?? systemWorktrees,
      roleList,
      roleEntry(roleList, role),
    );
  } catch (error) {
    return { role, state: "blocked", reason: errorMessage(error) };
  }
  const created = worktree ? { worktree } : {};
  if (!options.noBrief) {
    const block = roleCheckBlock(ports, root, role);
    if (block) {
      return { role, state: "blocked", ...block, ...created };
    }
  }
  let session: Session | undefined;
  try {
    [session] = await ports.launchSessions(
      ports,
      {
        command: "start",
        addresses: [role],
        root,
        harness: options.harness,
        noBrief: options.noBrief,
        send: false,
        newConversation: options.newConversation,
        handoffMarker: options.handoffMarker,
        help: false,
      },
      revision,
    );
    if (session === undefined) {
      throw new Error(`${role}: no session launched`);
    }
  } catch (error) {
    return { role, state: "blocked", reason: errorMessage(error), ...created };
  }
  return {
    role,
    harness: session.harness,
    state: session.observedState ?? session.state,
    action: session.action,
    pane: session.pane,
    ...(session.registered === false ? { conversation: session.id, registered: false } : {}),
    ...created,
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
  socket: string | undefined;
}

/** Keep a verified running runner, or start the workspace's runner and verify it. */
export function reconcileRunner(ports: RunnerPorts, root: string, notify: string[]): RunnerResult {
  const env = runnerEnv(ports.env, ports.socket);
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
 * The JSON report of start and stop: {schema, sessions, runner, wakes}, and `problems` for start.
 * The runner is null when the command left the workspace's Delivery Kit runner alone, and wakes
 * is null when stop left the wake pause alone.
 */
export function formatReport(
  sessions: unknown[],
  runner: RunnerResult | null,
  wakes: Json | null,
  problems?: string[],
): string {
  return JSON.stringify(
    { schema: 1, sessions, runner, wakes, ...(problems ? { problems } : {}) },
    null,
    2,
  );
}

/** start's problems that block nothing: each Codex thread it could not name. */
function startProblems(roles: RoleResult[]): string[] {
  return roles
    .filter((result) => result.nameStatus === "failed")
    .map((result) => `${result.role}: Codex thread name not set: ${result.nameReason}`);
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
    socket: sshAuthSock(),
    output: console.log,
  };
}

export async function main(
  overrides: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const ports: StartPorts = { ...defaultPorts(), ...overrides } as StartPorts;
  const options = parseStartArgs(argv);
  if (options.help) {
    ports.output(usage);
    return EXIT_OK;
  }
  const root = workspaceRoot(ports.env, options);
  const workspaceSettings = readWorkspaceSettings(root, ports.readFile);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const wake = workspaceWakeControl(root, ports);
  return withWorkspaceLifecycle(layout, () =>
    startWorkspace(ports, root, layout, options, wake, roleList, workspaceSettings),
  );
}

async function startWorkspace(
  ports: StartPorts,
  root: string,
  layout: Layout,
  options: StartRequest,
  wake: WakeControl,
  roleList: RoleList,
  workspaceSettings: WorkspaceSettings,
): Promise<number> {
  const {
    deliveryManaged,
    deliveryNotify,
    deliverySshAgent,
    sessions: settings,
  } = workspaceSettings;
  const roles = selectRoles(roleList, options.roles);
  assertHarness(roleList, options.harness, roles, options.noBrief);
  assertNotifyAddresses(roleList, deliveryNotify);
  const wakesWerePaused = wake.paused?.() === true;
  // Only an unscoped start manages the runner. Held preparation starts sessions only.
  const manageRunner = deliveryManaged && !options.roles.length && !options.noBrief;
  const roleResults: RoleResult[] = [];
  for (const role of roles) {
    const entry = roleEntry(roleList, role);
    const harness = (options.harness ?? entry.harness) as keyof typeof entry.conversations;
    // An unscoped start skips roles that Coordination Kit has not bound.
    if (!options.roles.length && entry.conversations[harness] === null) {
      roleResults.push({ role, harness, state: "unbound", action: "none" });
    } else {
      // eslint-disable-next-line no-await-in-loop
      roleResults.push(await launchRole(ports, roleList, options, role));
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
  const runnerPorts: RunnerPorts = {
    dk: ports.dk ?? workspaceDk(root),
    env: ports.env,
    socket:
      deliverySshAgent === "desktop"
        ? ports.socket
        : deliverySshAgent === "inherit"
          ? ports.env.SSH_AUTH_SOCK
          : undefined,
  };
  const runner = manageRunner ? reconcileRunner(runnerPorts, root, deliveryNotify) : null;
  const report = mergePrompts(roleResults, prompts);
  const problems = startProblems(report);
  const finish = (wakes: Json, code: number) => {
    ports.output(formatReport(report, runner, wakes, problems));
    return code;
  };
  const blocked = report.some((r) => r.state === "blocked") || runner?.action === "blocked";
  const failed = blocked || problems.length > 0;
  if (wakesWerePaused && !options.roles.length && !options.noBrief && !blocked) {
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
                (!session.remoteRequested &&
                  (session.harness === "codex" || settings.claudeRemoteControl))),
          )
        ) {
          throw new Error("Could not verify every registered session is live");
        }
        if (runner) {
          const env = runnerEnv(runnerPorts.env, runnerPorts.socket);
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
      return finish({ paused: true, resumed: false, reason: errorMessage(error) }, 1);
    }
    return finish({ paused: false, resumed: true }, failed ? 1 : 0);
  }
  return finish({ paused: wakesWerePaused, resumed: false }, failed ? 1 : 0);
}
