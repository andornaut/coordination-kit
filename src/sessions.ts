import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { checkoutProblem, remoteOriginProblems, writeLaunchSettings } from "./claude-launch.ts";
import { CHANNEL_SERVER } from "./claude-pane.ts";
import { installCodexPaneHook, setCodexThreadShort } from "./codex-pane.ts";
import {
  EXIT_OK,
  EXIT_PROBLEMS,
  helpText,
  parseCommandLine,
  UsageError,
  workspaceRoot,
} from "./command-line.ts";
import {
  countCoordination,
  errorMessage,
  readCoordinationStore,
  readRoleList,
  roleCheck,
  roleCheckBlock,
  selectedRoles,
  staleChannelProblems,
  workspaceLayout,
} from "./coordination-cli.ts";
import { deliveryDiagnostics } from "./delivery-runner.ts";
import { namePrompt } from "./frontend-stop.ts";
import { installedMessaging } from "./installed-kits.ts";
import { frontendFile, writePrivate } from "./private-file.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import {
  type GroupingContext,
  groupingFor,
  groupingPorts,
  inspectGroup,
  readLastRegroup,
} from "./session-grouping.ts";
import { orientationId, queueOrientation, startupInstructions } from "./session-instructions.ts";
import { inspectPanes, missingTmuxServer, processes, runTmux } from "./session-observation.ts";
import {
  launchArgs,
  modeMatches,
  plan,
  quote,
  remoteMatches,
  reportedSession,
  verification,
} from "./session-plan.ts";
import type {
  Layout,
  Orientation,
  Pane,
  Ports,
  Request,
  RoleCheckResult,
  RoleList,
  Session,
  Sleep,
  StartupInstructions,
  Tmux,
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
 * The launch configuration of a Claude frontend's wake channel, which runs
 * `coordination-kit wake serve`, behind the wake filter when the session launches outside its
 * checkout. The channel takes its role from the Claude session that starts it. Codex sessions have
 * none. With WRITE it replaces an earlier configuration.
 */
export function roleChannel<S extends Pick<Session, "harness" | "id" | "launchCwd">>(
  { root, stateDir }: Pick<Layout, "root" | "stateDir">,
  write: boolean,
  session: S,
): S & Pick<Session, "channelConfig" | "channelServer"> {
  if (session.harness !== "claude") {
    return session;
  }
  const server = CHANNEL_SERVER;
  const messaging = installedMessaging(root);
  if (messaging.cli === undefined) {
    throw new Error(messaging.reason);
  }
  const serve = [messaging.cli, "--root", root, "wake", "serve"];
  const path = frontendFile(stateDir, String(session.id), "mcp.json");
  const content = `${JSON.stringify(
    {
      mcpServers: {
        [server]: {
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
    throw new Error("Claude role channel configuration is not an owned regular file");
  }
  if (write && !(stat && readFileSync(path, "utf8") === content)) {
    writePrivate(path, content);
  }
  return { ...session, channelConfig: path, channelServer: server };
}

function paneMarkers(session: Session) {
  return {
    "session-role": session.role,
    "session-harness": session.harness,
    "agent-thread-id": session.id,
    "session-marker": session.marker,
  };
}

export function markPane(session: Session, tmux: Tmux = runTmux): void {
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
  tmux: Tmux = runTmux,
  root?: string,
): Session {
  if (session.state === "live") {
    if (session.missingMarkers) {
      markPane(session, tmux);
    }
    const hookReason =
      root && session.harness === "codex" && session.threadTitleConfigured && session.pane
        ? prepareCodexPaneHook(root, session.pane, tmux, false)
        : undefined;
    return {
      ...session,
      ...(hookReason ? { hookReason } : {}),
      action: session.missingMarkers ? "markers-repaired" : "preserved",
    };
  }
  if (session.state !== "missing" && session.state !== "dead") {
    throw new Error(`${session.role}: ${session.reason}`);
  }
  // Quote every token, including the working directory and exact native ID.
  const launchEnv =
    session.harness === "mistral" && root
      ? [
          "-u",
          "CODEX_THREAD_ID",
          "-u",
          "CLAUDE_CODE_SESSION_ID",
          "-u",
          "VIBE_SESSION",
          "-u",
          "WORKSPACE_KIT_MISTRAL_ROLE",
          `COORDINATION_KIT_ROOT=${root}`,
          `WORKSPACE_KIT_MISTRAL_ROLE=${session.role}`,
        ]
      : [`CODEX_CONTROL_SOCKET=${socket}`];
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
    const tmuxSession = String(session.tmuxSession);
    const existing = tmuxSessions.includes(tmuxSession);
    const name = String(session.name);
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
    root && session.harness === "codex" ? prepareCodexPaneHook(root, pane, tmux, true) : undefined;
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
 * Run `status` or `instructions`. Both print one JSON report and exit 0, except that
 * `instructions --send` exits 1 when it reports an orientation as not-sent or unavailable.
 */
export async function main(
  ports: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const invocation = parseCommandLine(argv);
  if (invocation.kind === "help") {
    (ports.output ?? console.log)(helpText(invocation.command));
    return EXIT_OK;
  }
  if (invocation.kind === "version") {
    throw new UsageError("--version is handled by the CLI");
  }
  return runSessionCommand(ports, invocation.request);
}

/** Run a parsed `status` or `instructions` and return its exit code. */
export async function runSessionCommand(ports: Ports, request: Request): Promise<number> {
  const root = workspaceRoot(ports.env ?? process.env, request);
  const sessions = await runSessions(ports, { ...request, root });
  const unsent = sessions.some((session) =>
    ["not-sent", "unavailable"].includes(session.orientation?.state ?? ""),
  );
  return request.command === "instructions" && request.send && unsent ? EXIT_PROBLEMS : EXIT_OK;
}

/**
 * Run `status` or `instructions` for a parsed request, print its report and return its sessions.
 */
export async function runSessions(ports: Ports, request: Request): Promise<Session[]> {
  if (request.command !== "status" && request.command !== "instructions") {
    throw new Error(`Run workspace-kit ${request.command} through its own entry point`);
  }
  const { report, sessions } = await sessionReport(ports, request, request.command);
  (ports.output ?? console.log)(JSON.stringify(report, null, 2));
  return sessions;
}

/**
 * Launch the sessions `start` selected and return them. Start passes the role list revision it
 * planned with as expectedRevision.
 */
export async function launchSessions(
  ports: Ports,
  request: Request,
  expectedRevision?: number,
): Promise<Session[]> {
  return (await sessionReport(ports, request, "launch", expectedRevision)).sessions;
}

/**
 * Send one role its startup instructions as `instructions --send ADDRESS` does, with its checks, and
 * return the orientation.
 */
export async function sendInstructions(
  ports: Ports,
  root: string,
  role: string,
  expectedRevision: number,
): Promise<Orientation | undefined> {
  const request: Request = {
    command: "instructions",
    addresses: [role],
    all: false,
    root,
    help: false,
    send: true,
  };
  const { sessions } = await sessionReport(ports, request, "instructions", expectedRevision);
  return sessions[0]?.orientation;
}

const INSTRUCTION_ATTEMPTS = 30;

/**
 * Send ROLE, which just moved to its checkout, its startup instructions. One that was not stored is
 * retried for a bounded time, because Claude moves the transcript that the role check reads. The
 * message has a key, so a session that has its instructions does not get them again. BEFORE is the
 * orientation to report when no attempt gives another.
 */
export async function instructMoved(
  ports: Ports & { sleep: Sleep },
  { revision, root }: Pick<RoleList, "revision" | "root">,
  role: string,
  before: Orientation = { id: "unknown", state: "not-sent" },
): Promise<Orientation> {
  let orientation = before;
  for (let attempt = 0; attempt < INSTRUCTION_ATTEMPTS; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop
      orientation = (await sendInstructions(ports, root, role, revision)) ?? orientation;
    } catch (error) {
      orientation = { ...orientation, reason: errorMessage(error) };
    }
    if (orientation.state !== "not-sent") {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(1000);
  }
  return orientation;
}

export const unsentProblem = (role: string, orientation: Orientation | undefined): Problem =>
  problem(
    "instructions-not-sent",
    `${role}: startup instructions not sent: ${String(orientation?.reason)}. ` +
      `Run workspace-kit instructions --send ${role}`,
    role,
  );

const CHECKOUT_PROBLEMS: ProblemCode[] = [
  "checkout-not-reached",
  "checkout-path-unsupported",
  "checkout-settings-invalid",
];

/** A refused launch whose problems share a code that `start` reports instead of session-blocked. */
export class LaunchRefused extends Error {
  readonly problemCode: ProblemCode | undefined;
  constructor(message: string, problems: Problem[]) {
    super(message);
    this.problemCode = CHECKOUT_PROBLEMS.find((code) =>
      problems.every((entry) => entry.code === code),
    );
  }
}

/** A problem for each of SESSIONS whose group is not verified. */
export function unverifiedGroupProblems(
  sessions: Pick<Session, "group" | "regroup" | "role">[],
): Problem[] {
  return sessions
    .filter(({ group }) => group?.state === "unverified")
    .map(({ group, regroup, role }) =>
      problem(
        "group-unverified",
        `${role}: the session's group in its app is not verified: ${String(group?.reason)}. ${
          regroup?.action === "scheduled"
            ? "A regroup is scheduled for when the session is idle"
            : `Run workspace-kit regroup ${role}`
        }`,
        role,
      ),
    );
}

type SessionMode = "status" | "instructions" | "launch";

/**
 * The sessions status reports when tmux inspection failed, planned without panes: each bound
 * session is blocked with the failure as its reason, since its pane and state are unknown.
 */
function unreadablePanes(sessions: Session[], failure: string): Session[] {
  return sessions.map((session) =>
    session.state === "unbound" ? session : { ...session, state: "blocked", reason: failure },
  );
}

async function sessionReport(
  ports: Ports,
  request: Request,
  command: SessionMode,
  expectedRevision?: number,
): Promise<{ report: Record<string, unknown>; sessions: Session[] }> {
  if (!request.addresses.length && command !== "status") {
    throw new Error("Select at least one ADDRESS");
  }
  const root = workspaceRoot(ports.env ?? process.env, request);
  const settings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const socketPath = roleList.codexControlSocket;
  const roles = selectedRoles(roleList, request);
  const env = ports.env ?? process.env;
  const options = {
    roles,
    // Coordination Kit's role check reports unbound roles; status lists them.
    includeUnbound: command === "status",
    settings,
  };
  if (expectedRevision !== undefined && roleList.revision !== expectedRevision) {
    throw new Error("Registry changed; re-plan");
  }
  const exactRoleList = () => {
    const current = readRoleList(ports, root);
    return current.revision === roleList.revision ? current : null;
  };
  // status reports a failed tmux inspection instead of failing; see unreadablePanes.
  const inspection: { failure?: string } = {};
  const snapshot = (previousSession?: Session) => {
    const all = (ports.processes ?? (() => processes("/proc", socketPath)))();
    let panes: Pane[];
    try {
      panes = (ports.panes ?? inspectPanes)(all);
    } catch (error) {
      if (command !== "status") {
        throw error;
      }
      inspection.failure = errorMessage(error);
      panes = [];
    }
    const current = exactRoleList();
    return current ? plan(current, { ...options, previousSession }, panes, all) : null;
  };
  const observeSession = (role: string, previous?: Session) =>
    snapshot(previous)?.find((session) => session.role === role);
  const grouper: GroupingContext = {
    ports: groupingPorts(ports),
    settings,
    roleList,
    stateDir: layout.stateDir,
    observe: (role) => observeSession(role),
    current: exactRoleList,
  };
  const planned = snapshot();
  if (!planned) {
    throw new Error("Registry changed; re-plan");
  }
  let sessions: Session[] =
    inspection.failure === undefined
      ? planned.map((session) => namePrompt(ports.tmux ?? runTmux, session))
      : unreadablePanes(planned, inspection.failure);
  if (command === "instructions") {
    sessions = sessions.map((session) => ({
      ...session,
      instructions: session.id ? startupInstructions(layout, roleList, session, true) : null,
    }));
  }
  const warnings: Problem[] = [];
  const problems: Problem[] = sessions
    .filter((s) => s.state === "blocked")
    .map((s) =>
      problem(
        s.reason === inspection.failure ? "tmux-unavailable" : (s.problemCode ?? "session-blocked"),
        `${s.role}: ${s.reason}`,
        s.role,
      ),
    );
  // Whether status read every source it reports for the selected roles.
  let complete = inspection.failure === undefined || sessions.every((s) => s.state === "unbound");
  for (const session of sessions) {
    if (session.state === "live" && !remoteMatches(settings, session)) {
      problems.push(
        problem(
          "remote-configuration-mismatch",
          `${session.role}: live frontend lacks matching remote configuration; preserved`,
          session.role,
        ),
      );
    }
    if (session.state === "live" && !modeMatches(settings, session)) {
      problems.push(
        problem(
          "mode-mismatch",
          `${session.role}: live frontend does not run in the configured ` +
            `${session.mode} mode; preserved`,
          session.role,
        ),
      );
    }
  }
  for (const session of sessions) {
    if (!existsSync(session.cwd)) {
      problems.push(
        problem(
          "working-directory-missing",
          `${session.role}: working directory missing: ${session.cwd}`,
          session.role,
        ),
      );
    }
  }
  for (const session of sessions.filter((s) => s.id && s.state !== "live")) {
    try {
      roleChannel(layout, false, session);
    } catch (error) {
      problems.push(problem("wake-channel-invalid", errorMessage(error), session.role));
    }
    const found = session.launchCwd ? checkoutProblem(session.role, session.cwd, env) : null;
    if (found) {
      problems.push(found);
    }
  }
  if (command === "status") {
    problems.push(
      ...remoteOriginProblems(
        settings,
        root,
        sessions
          .filter((session) => session.harness === "claude")
          .map((session) => session.launchCwd ?? session.cwd),
      ),
    );
  }
  if (command === "status") {
    const grouped = await Promise.all(
      sessions.map(async (session) => {
        const regroup = readLastRegroup(layout.stateDir, session.id);
        return {
          ...session,
          group: await inspectGroup(grouper, session),
          ...(regroup ? { regroup } : {}),
        };
      }),
    );
    problems.push(...unverifiedGroupProblems(grouped));
    for (const [index, session] of grouped.entries()) {
      sessions[index] = session;
    }
  }
  if (command === "instructions" && request.send) {
    for (const [index, session] of sessions.entries()) {
      const instructions = session.instructions as StartupInstructions;
      const block = roleCheckBlock(ports, root, session.role);
      if (block) {
        sessions[index] = {
          ...session,
          state: "blocked",
          ...block,
          orientation: {
            id: orientationId(session, instructions),
            state: "not-sent",
            reason: block.reason,
          },
        };
        continue;
      }
      const fresh = observeSession(session.role);
      const eligible =
        problems.length === 0 &&
        fresh?.state === "live" &&
        remoteMatches(settings, fresh) &&
        modeMatches(settings, fresh) &&
        fresh.id === session.id;
      sessions[index] = {
        ...session,
        observedState: fresh?.state ?? "unverified",
        orientation:
          eligible && fresh
            ? queueOrientation(ports, root, fresh, instructions)
            : {
                id: orientationId(session, instructions),
                state: "not-sent",
                reason:
                  "Fresh exact live session, matching remote configuration and launch mode, " +
                  "and unchanged registry required",
              },
      };
    }
  }
  if (command === "launch") {
    if (problems.length) {
      throw new LaunchRefused(problems.map(({ message }) => message).join("; "), problems);
    }
    const lockPath = resolve(layout.stateDir, "session-resume.lock");
    const tmux = ports.tmux ?? runTmux;
    await resumeLock(lockPath, async () => {
      for (const [index, session] of sessions.entries()) {
        let fresh = observeSession(session.role);
        if (!fresh) {
          throw new Error("Registry changed; re-plan");
        }
        const instructions = startupInstructions(layout, roleList, fresh, true);
        if (fresh.state !== "live") {
          fresh = writeLaunchSettings(layout, roleChannel(layout, true, fresh), env);
        }
        const result = launchSession(fresh, socketPath, tmux, root);
        const observe = () => observeSession(session.role);
        // Start confirms a client prompt of these sessions, verifies their group, moves them to
        // their checkout and then sends the instructions; see reachCheckouts.
        const moving =
          result.action === "launch-requested" &&
          (fresh.launchCwd !== undefined || fresh.remoteControl === true);
        const started = result.action === "launch-requested" && !moving;
        const observed = started
          ? // eslint-disable-next-line no-await-in-loop
            await observeStartup(result, observe, ports.startupWait)
          : observe();
        const nativeCwd = roleList.roles[session.role]?.codexNativeCwd;
        const grouping: Pick<Session, "groupingStatus" | "groupingReason"> = {};
        if (
          observed?.state === "live" &&
          observed.harness === "codex" &&
          observed.id &&
          observed.pane === result.pane &&
          nativeCwd &&
          socketPath
        ) {
          // eslint-disable-next-line no-await-in-loop
          const grouped = await groupingFor("codex").establish(grouper, observed, false);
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
        const orientation =
          started &&
          observed?.state === "live" &&
          observed.pane === result.pane &&
          observed.id === fresh.id &&
          observed.harness === fresh.harness &&
          remoteMatches(settings, observed) &&
          modeMatches(settings, observed) &&
          exactRoleList()
            ? queueOrientation(ports, root, observed, instructions)
            : {
                id: orientationId(fresh, instructions),
                state: "not-sent",
                reason: moving
                  ? "The session was not ready in its checkout"
                  : started
                    ? "Fresh frontend or unchanged binding could not be verified"
                    : "Existing owner preserved",
                ...(started
                  ? {
                      nextAction:
                        "Verify the exact live binding, then run " +
                        `./node_modules/.bin/workspace-kit instructions --send ${session.role} ` +
                        "from the workspace root",
                    }
                  : {}),
              };
        sessions[index] = {
          ...result,
          ...grouping,
          instructions,
          orientation,
          ...(observed?.state === "live"
            ? {}
            : {
                reason:
                  (observed && namePrompt(tmux, observed).reason) ??
                  (fresh.harness === "mistral"
                    ? "Vibe native session could not be verified after launch"
                    : "The session could not be verified after launch"),
              }),
          observedState: observed?.state ?? "unverified",
        };
      }
    });
  }
  // Status adds Coordination Kit's identity checks, the wake pause, each role's questions, holds
  // and unread messages, and the Delivery Kit runner to the process and pane facts above.
  let status = {};
  if (command === "status") {
    let identity: RoleCheckResult | null = null;
    try {
      identity = roleCheck(ports, root, options.roles);
      problems.push(...identity.report.problems);
      warnings.push(...identity.report.warnings);
    } catch (error) {
      complete = false;
      problems.push(problem("role-check-unavailable", errorMessage(error)));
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
    const coordination = countCoordination(roleList, options.roles, store);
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
    problems.push(...staleChannelProblems(store, options.roles));
    status = {
      roleCheck: identity,
      wakes: { paused },
      coordination,
      delivery: { managed: settings.deliveryManaged, ...delivery },
    };
  }
  const report = {
    schema: command === "instructions" ? 3 : 2,
    ...(command === "status" ? { complete } : {}),
    revision: roleList.revision,
    verification,
    codexControlSocket: socketPath,
    ...status,
    sessions: sessions.map(reportedSession),
    problems,
    warnings,
  };
  return { report, sessions };
}
