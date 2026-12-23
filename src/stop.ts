// `workspace-kit stop`: end sessions within a bounded time, by the client's own exit, then SIGTERM, then
// SIGKILL. The membership and the conversation stay, so the next start resumes them.
import { viewPane } from "./claude-pane.ts";
import { interruptCodexTurn } from "./codex-thread.ts";
import { CodexUnreachable } from "./codex-thread-name.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./command-line.ts";
import { codexSocket, readCrewList, selectedSessions } from "./coordination-cli.ts";
import { stopCommandTimeout, stopManagedRunner, workspaceDk } from "./delivery-runner.ts";
import { blockedProblems, type LifecycleReport, printLifecycle } from "./lifecycle-report.ts";
import { namePrompt } from "./pane-prompt.ts";
import { piRoam } from "./pi-roam.ts";
import { problem } from "./problems.ts";
import { type SessionContext, sessionContext } from "./session-context.ts";
import { DETACHED, ownsCaller, runDetached } from "./session-grouping.ts";
import { observeSessions, readProcesses } from "./session-observation.ts";
import { sendKeys } from "./tmux.ts";
import type { Ports, ProcessInfo, Request, Session } from "./types.ts";
import { errorMessage } from "./values.ts";
import { withWorkspaceLifecycle, workspaceWakeControl } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

/** How long the client's exit, and then SIGTERM, may take. */
const STEP_MS = 10000;
/** How long the system may take to end a killed process. */
const KILL_MS = 5000;
/** How often the exit keys are sent. */
const KEYS_MS = 2000;
const POLL_MS = 250;
/** How long a detached stop waits for the lock: longer than another stop holds it. */
const DETACHED_WAIT_SECONDS = 7200;

interface StopResult extends Pick<Session, "crew" | "harness" | "name" | "problemCode"> {
  state: "stopped" | "blocked" | "scheduled";
  action?: "already-stopped";
  /** The step that ended the frontend. */
  endedBy?: "exit" | "sigterm" | "sigkill" | "archive";
  /** A turn still ran when its time was over. */
  interrupted?: true;
  /** Claude's prompt held text that was not submitted. */
  draftLost?: true;
  reason?: string | undefined;
  /** When other sessions can take the work items of a Codex session. */
  itemsFree?: string;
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
    const { crewList, ports } = this.#context;
    const at = ports.now();
    // The sessions that stop at the same time share one reading of the process table.
    if (fresh || !this.#snapshot || at - this.#snapshot.at >= POLL_MS / 2) {
      this.#snapshot = { at, all: readProcesses(ports, crewList) };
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

  /** Press the client's exit keys until the frontend ends. CLEAN is an idle, empty prompt. */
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

  async #stop(planned: Session, label: Pick<Session, "crew" | "harness" | "name">) {
    const session = target(planned);
    const blocked = (reason: string): StopResult => ({ ...label, state: "blocked", reason });
    if (session.state === "missing" || session.state === "dead") {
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
        ...blocked(reason ?? "The frontend changed before the stop"),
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

  /** Wait for the turn of a Pi Roam session, then archive it, which ends its worker and its wakes. */
  async #archive(session: Session, label: Pick<Session, "crew" | "harness" | "name">) {
    const { crewList, ports, settings } = this.#context;
    let current: Session | undefined = session;
    const idle = await this.#until(
      session.state === "live" ? this.#turnMs : 0,
      () => current?.busy !== true,
      () => (current = this.#context.observe(session.name)),
    );
    if (current?.state !== "live") {
      return { ...label, state: "blocked" as const, reason: current?.reason };
    }
    piRoam(ports, crewList, settings, { op: "archive", session: session.conversation });
    return {
      ...label,
      state: "stopped" as const,
      endedBy: "archive" as const,
      ...(idle ? {} : { interrupted: true as const }),
    };
  }

  /** Codex runs turns in its app server, where they outlive the frontend. */
  async #endTurn(stopped: StopResult, conversation: string): Promise<StopResult> {
    const { crewList, ports } = this.#context;
    const free = {
      ...stopped,
      itemsFree: "Within 90 seconds, when the Codex app server has unloaded the conversation",
    };
    const result = stopped.action ? stopped : free;
    try {
      const interrupt = ports.codexInterrupt ?? interruptCodexTurn;
      return (await interrupt(codexSocket(crewList), conversation))
        ? { ...free, interrupted: true }
        : result;
    } catch (error) {
      return stopped.action && error instanceof CodexUnreachable
        ? result
        : { ...result, turnReason: errorMessage(error) };
    }
  }

  async run(session: Session): Promise<StopResult> {
    const { crew, harness, name } = session;
    const label = { name, crew, harness };
    try {
      return await this.#stop(session, label);
    } catch (error) {
      return { ...label, state: "blocked", reason: errorMessage(error) };
    }
  }
}

/** Run a parsed `stop` and return its exit code. */
export async function runStop(ports: Ports, request: Request): Promise<number> {
  const report = await stopSessions(ports, request);
  printLifecycle(ports, request, report);
  return report.problems.length ? EXIT_PROBLEMS : EXIT_OK;
}

interface StopReport extends LifecycleReport<StopResult> {
  /** Whether a detached process does the whole command, because it ends the session that runs this. */
  scheduled: boolean;
}

/** Stop the selected sessions for REQUEST, a `stop` or a `restart`. */
export async function stopSessions(ports: Ports, request: Request): Promise<StopReport> {
  const env = ports.env ?? process.env;
  const root = workspaceRoot(env, request);
  const settings = readWorkspaceSettings(root, ports.readFile);
  const select = () => {
    const crewList = readCrewList(ports, root);
    const names = selectedSessions(crewList, request);
    return {
      context: sessionContext(ports, settings, crewList),
      names,
      selected: observeSessions(crewList, settings, ports, names),
    };
  };
  const { context: planned, names, selected } = select();
  if (ownsCaller(planned, selected.map(target))) {
    // The stop would end its own command with the turn that runs it.
    const detachedOutput = runDetached(planned.ports.tmux, root, [
      request.command,
      ...(request.all ? ["--all"] : names.flatMap((name) => ["--session", name])),
      ...(request.now ? ["--now"] : []),
    ]);
    const scheduled = selected.map(({ crew, harness, name }) => ({
      name,
      crew,
      harness,
      state: "scheduled" as const,
    }));
    return {
      scheduled: true,
      sessions: scheduled,
      runner: null,
      wakes: null,
      detachedOutput,
      problems: [],
    };
  }
  const operation = async () => {
    if (request.all) {
      await workspaceWakeControl(root, ports).set!(true);
    }
    // Read again under the lock, which a start or a Codex reset can have held.
    const { context, selected: current } = select();
    const stopper = new Stopper(context, request.now ? 0 : settings.stopTimeoutSeconds * 1000);
    const report = await Promise.all(current.map((session) => stopper.run(session)));
    // After the sessions, because it waits for the deliveries that run.
    const runner =
      request.all && settings.deliveryManaged
        ? stopManagedRunner({ dk: ports.dk ?? workspaceDk(root, stopCommandTimeout), env }, root)
        : null;
    const problems = [
      ...blockedProblems(report, runner),
      ...report.flatMap(({ name, turnReason }) =>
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
    const wakes = request.all ? { paused: true } : null;
    return { scheduled: false, sessions: report, runner, wakes, problems };
  };
  return withWorkspaceLifecycle(
    planned,
    operation,
    env[DETACHED] === undefined ? undefined : DETACHED_WAIT_SECONDS,
  );
}
