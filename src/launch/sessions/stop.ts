// `session stop`: end sessions within a bounded time, by the frontend's own exit, then SIGTERM,
// then SIGKILL. The membership and the conversation stay, so the next start resumes them.
import { errorMessage } from "../../core/errors.ts";
import { viewPane } from "../claude/pane.ts";
import { interruptCodexTurn } from "../codex/thread.ts";
import { CodexUnreachable } from "../codex/threadName.ts";
import { stopCommandTimeout, stopManagedRunner, workspaceDk } from "../delivery/deliveryRunner.ts";
import { namePrompt } from "../panes/prompt.ts";
import { sendKeys } from "../panes/tmux.ts";
import { piRoam } from "../pi/roam.ts";
import { problem } from "../problems.ts";
import type { Report } from "../report.ts";
import { selectedSessions } from "../sessionList.ts";
import type { Ports, ProcessInfo, Session, StopRequest, WorkspaceSettings } from "../types.ts";
import { requestContext, type SessionContext, sessionContext } from "./context.ts";
import { DETACHED, ownsCaller, runDetached } from "./grouping.ts";
import { blockedProblems, type LifecycleReport, lifecycleReport } from "./lifecycleReport.ts";
import { observeSessions, readProcesses } from "./observation.ts";
import { isStopped } from "./plan.ts";
import { LONG_WAIT_SECONDS, withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

/** How long the frontend's exit may take, and then SIGTERM. */
const STEP_MS = 10000;
/** How long the system may take to end a killed process. */
const KILL_MS = 5000;
/** How often the exit keys are sent. */
const KEYS_MS = 2000;
const POLL_MS = 250;

interface StopResult extends Pick<Session, "address" | "harness" | "name" | "problemCode"> {
  state: "stopped" | "blocked";
  action?: "already-stopped";
  /** The step that ended the frontend. */
  endedBy?: "exit" | "sigterm" | "sigkill" | "archive";
  /** A turn still ran when its time was over. */
  interrupted?: true;
  /** Claude's prompt held text that was not submitted. */
  draftLost?: true;
  reason?: string | undefined;
  /** Why a Codex turn can still run in the app server. */
  turnReason?: string;
}

/** What a pane shows: whether a turn runs, and what is in the way of the exit keys. */
interface Shown {
  busy: boolean;
  draft: boolean;
  dialog: boolean;
}

function show({ ports }: SessionContext, { harness, pane }: Session): Shown {
  if (!pane) {
    return { busy: false, draft: false, dialog: false };
  }
  try {
    if (harness === "claude") {
      const { busy, obstacle, typed } = viewPane(ports.tmux, pane);
      return { busy, draft: Boolean(typed), dialog: obstacle !== null };
    }
    const text = ports.tmux(["capture-pane", "-p", "-t", pane]);
    const turn = harness === "pi" ? /^─+ \S Working ─/m : /\besc to interrupt\b/i;
    return { busy: turn.test(text), draft: false, dialog: false };
  } catch {
    return { busy: false, draft: false, dialog: false };
  }
}

function press({ ports }: SessionContext, { harness, pane }: Session, key: string): void {
  try {
    sendKeys(ports.tmux, String(pane), harness, key);
  } catch {
    // The signals follow.
  }
}

/** SESSION with its owner as the frontend to end, when its pane does not verify one. */
function target(session: Session): Session {
  const { owner } = session;
  if (session.frontendPid !== undefined || !owner) {
    return session;
  }
  const found = { ...session, frontendPid: owner.pid, frontendStartTime: owner.startTime };
  delete found.pane;
  return owner.pane ? { ...found, pane: owner.pane } : found;
}

class Stopper {
  readonly #context: SessionContext;
  readonly #turnMs: number;
  #snapshot: { at: number; all: ProcessInfo[] } | undefined;

  constructor(context: SessionContext, turnMs: number) {
    this.#context = context;
    this.#turnMs = turnMs;
  }

  /** The frontend while it runs. Its start time tells it from a later process with its PID. */
  #frontend(
    { frontendPid, frontendStartTime, harness }: Session,
    fresh = false,
  ): ProcessInfo | undefined {
    const { ports, sessionList } = this.#context;
    const at = ports.now();
    // The sessions that stop at the same time share one reading of the process table.
    if (fresh || !this.#snapshot || at - this.#snapshot.at >= POLL_MS / 2) {
      this.#snapshot = { at, all: readProcesses(ports, sessionList) };
    }
    return this.#snapshot.all.find(
      (process) =>
        process.pid === frontendPid &&
        process.startTime === frontendStartTime &&
        process.harness === harness,
    );
  }

  /** Wait up to TIMEOUT-MS until DONE. EACH runs after every check that fails. */
  async #until(timeoutMs: number, done: () => boolean, each = () => {}): Promise<boolean> {
    const { now, sleep } = this.#context.ports;
    const deadline = now() + timeoutMs;
    while (!done()) {
      if (now() >= deadline) {
        return false;
      }
      each();
      // eslint-disable-next-line no-await-in-loop
      await sleep(POLL_MS);
    }
    return true;
  }

  /** Press the exit keys until the frontend ends. CLEAN is an idle, empty prompt. */
  #exit(session: Session, clean: boolean): Promise<boolean> {
    const { now } = this.#context.ports;
    let next = now();
    let clear = !clean;
    return this.#until(
      STEP_MS,
      () => !this.#frontend(session),
      () => {
        if (now() >= next) {
          next = now() + KEYS_MS;
          // C-c ends a turn, a dialog or a draft. C-d twice exits at an empty prompt.
          for (const key of [...(clear ? ["C-c"] : []), "C-d", "C-d"]) {
            press(this.#context, session, key);
          }
          clear = true;
        }
      },
    );
  }

  /** Send SIGNAL to the frontend, verified again, and wait for its end. */
  async #signal(
    session: Session,
    conversation: ProcessInfo["conversation"],
    signal: "SIGTERM" | "SIGKILL",
    timeoutMs: number,
  ): Promise<boolean> {
    const found = this.#frontend(session, true);
    if (!found) {
      return true;
    }
    if (found.conversation !== conversation) {
      throw new Error(`Process ${found.pid} could not be verified again before ${signal}`);
    }
    try {
      (this.#context.ports.signal ?? ((pid, name) => process.kill(pid, name)))(
        session.frontendPid!,
        signal,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        throw error;
      }
    }
    return this.#until(timeoutMs, () => !this.#frontend(session));
  }

  async #stop(planned: Session, label: Pick<Session, "address" | "harness" | "name">) {
    const session = target(planned);
    const blocked = (reason: string): StopResult => ({ ...label, state: "blocked", reason });
    if (isStopped(session)) {
      const stopped: StopResult = { ...label, state: "stopped", action: "already-stopped" };
      // A frontend that crashed, or an earlier stop, can leave its turn running.
      return session.harness === "codex" ? this.#endTurn(stopped, session.conversation) : stopped;
    }
    if (session.harness === "pi-roam") {
      return this.#archive(session, label);
    }
    const frontend = session.frontendPid === undefined ? undefined : this.#frontend(session, true);
    if (!frontend) {
      const { problemCode, reason } = namePrompt(this.#context.ports.tmux, session);
      return {
        ...blocked(reason ?? "The session changed before the stop"),
        ...(problemCode ? { problemCode } : {}),
      };
    }
    let shown: Shown;
    const idle = await this.#until(this.#turnMs, () => {
      shown = show(this.#context, session);
      return !shown.busy || !this.#frontend(session);
    });
    const { dialog, draft } = shown!;
    const { conversation } = frontend;
    const endedBy =
      // Pi's exit keys depend on the user's key bindings, and it ends cleanly on SIGTERM.
      session.pane &&
      session.harness !== "pi" &&
      (await this.#exit(session, idle && !draft && !dialog))
        ? "exit"
        : (await this.#signal(session, conversation, "SIGTERM", STEP_MS))
          ? "sigterm"
          : (await this.#signal(session, conversation, "SIGKILL", KILL_MS))
            ? "sigkill"
            : null;
    if (endedBy === null) {
      return blocked(`Process ${frontend.pid} did not end after SIGKILL`);
    }
    const stopped: StopResult = {
      ...label,
      state: "stopped",
      endedBy,
      ...(idle ? {} : { interrupted: true }),
      ...(draft ? { draftLost: true } : {}),
    };
    return session.harness === "codex" ? this.#endTurn(stopped, session.conversation) : stopped;
  }

  /**
   * Wait for the turn of a Pi Roam session, then archive it, which ends its worker and its wakes.
   */
  async #archive(session: Session, label: Pick<Session, "address" | "harness" | "name">) {
    const { ports, sessionList, settings } = this.#context;
    let current: Session | undefined = session;
    const idle = await this.#until(
      session.state === "live" ? this.#turnMs : 0,
      () => current?.busy !== true,
      () => (current = this.#context.observe(session.name)),
    );
    if (current?.state !== "live") {
      return { ...label, state: "blocked" as const, reason: current?.reason };
    }
    piRoam(ports, sessionList, settings, { op: "archive", session: session.conversation });
    return {
      ...label,
      state: "stopped" as const,
      endedBy: "archive" as const,
      ...(idle ? {} : { interrupted: true as const }),
    };
  }

  /** Codex runs turns in its app server, where they outlive the frontend. */
  async #endTurn(stopped: StopResult, conversation: string): Promise<StopResult> {
    const { ports, sessionList } = this.#context;
    try {
      const interrupt = ports.codexInterrupt ?? interruptCodexTurn;
      return (await interrupt(sessionList.codexControlSocket, conversation))
        ? { ...stopped, interrupted: true }
        : stopped;
    } catch (error) {
      return stopped.action && error instanceof CodexUnreachable
        ? stopped
        : { ...stopped, turnReason: errorMessage(error) };
    }
  }

  async run(session: Session): Promise<StopResult> {
    const { address, harness, name } = session;
    const label = { name, address, harness };
    try {
      return await this.#stop(session, label);
    } catch (error) {
      return { ...label, state: "blocked", reason: errorMessage(error) };
    }
  }
}

/** End the sessions that REQUEST selects. */
export async function runStop(ports: Ports, request: StopRequest): Promise<Report> {
  const context = requestContext(ports, request);
  return lifecycleReport(
    await runOrSchedule(context, "stop", request, () =>
      stopSessions(ports, context.settings, request),
    ),
  );
}

/**
 * Run OPERATION, which ends the sessions that REQUEST selects, under the lifecycle lock. When one
 * of them runs this command, a detached process runs the whole VERB instead, because the stop would
 * end it with the turn.
 */
export async function runOrSchedule(
  context: SessionContext,
  verb: "restart" | "stop",
  request: StopRequest,
  operation: () => Promise<LifecycleReport>,
): Promise<LifecycleReport> {
  const { ports, sessionList, settings } = context;
  const names = selectedSessions(sessionList, request);
  const selected = observeSessions(sessionList, settings, ports, names);
  if (!ownsCaller(context, selected.map(target))) {
    const detached = (ports.env ?? process.env)[DETACHED] !== undefined;
    return withWorkspaceLifecycle(context, operation, detached ? LONG_WAIT_SECONDS : undefined);
  }
  const output = runDetached(ports, sessionList.root, [
    "session",
    verb,
    ...(request.all ? ["--all"] : names.flatMap((name) => ["--session", name])),
    ...(request.now ? ["--now"] : []),
  ]);
  return {
    sessions: selected.map(({ address, harness, name }) => ({
      name,
      address,
      harness,
      state: "scheduled",
    })),
    runner: null,
    wakes: null,
    detachedOutput: output,
    problems: [],
  };
}

/** Stop the sessions that a `stop` or `restart` selects. The caller holds the lifecycle lock. */
export async function stopSessions(
  ports: Ports,
  settings: WorkspaceSettings,
  request: StopRequest,
): Promise<LifecycleReport<StopResult>> {
  const { root } = request;
  const env = ports.env ?? process.env;
  if (request.all) {
    await ports.coordination.setWakesPaused(true);
  }
  // Read under the lock, which a start or a Codex reset can have held.
  const sessionList = ports.coordination.sessionList();
  const context = sessionContext(ports, settings, sessionList);
  const names = selectedSessions(sessionList, request);
  const selected = observeSessions(sessionList, settings, ports, names);
  const stopper = new Stopper(context, request.now ? 0 : settings.stopTimeoutSeconds * 1000);
  const sessions = await Promise.all(selected.map((session) => stopper.run(session)));
  // After the sessions, because it waits for the deliveries that run.
  const runner =
    request.all && settings.deliveryManaged
      ? stopManagedRunner({ dk: ports.dk ?? workspaceDk(root, stopCommandTimeout), env }, root)
      : null;
  const problems = [
    ...blockedProblems(sessions, runner),
    ...sessions.flatMap(({ name, turnReason }) =>
      turnReason === undefined
        ? []
        : [
            problem(
              "codex-turn-not-interrupted",
              `a turn can still run in the Codex app server: ${turnReason}`,
              name,
            ),
          ],
    ),
  ];
  return { sessions, runner, wakes: request.all ? { paused: true } : null, problems };
}
