// `session stop`: end sessions once they are idle, by the frontend's own exit, then SIGTERM, then
// SIGKILL, and close its pane. The membership and the conversation stay, so the next start resumes
// them. Only a one-off session whose work is finished is removed, with its address.
import { recordAct } from "../../adapters/shared/kitAct.ts";
import { sessionArgs, type SessionIdentity, sessionLabel } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import { viewPane } from "../claude/pane.ts";
import { interruptCodexTurn } from "../codex/thread.ts";
import { CodexUnreachable } from "../codex/threadName.ts";
import type { LeadChange, SessionEntry } from "../coordination.ts";
import {
  type RunnerResult,
  stopCommandTimeout,
  stopManagedRunner,
  workspaceDk,
} from "../delivery/deliveryRunner.ts";
import { viewEditor } from "../panes/editor.ts";
import { namePrompt, PROMPT_REASONS } from "../panes/prompt.ts";
import { sendKeys } from "../panes/tmux.ts";
import { piRoam } from "../pi/roam.ts";
import { type Problem, problem, restartCommand } from "../problems.ts";
import type { Report } from "../report.ts";
import { codexSocket, roleEntry, selectedSessions, sessionEntry } from "../sessionList.ts";
import type { Ports, ProcessInfo, Session, StopRequest, WorkspaceSettings } from "../types.ts";
import { archivedOf, startableSessions } from "./archived.ts";
import { requestContext, type SessionContext } from "./context.ts";
import {
  callersOf,
  DETACHED,
  detachedCli,
  runDetachedFor,
  WHILE_ARCHIVED,
  WHILE_FINISHED,
} from "./grouping.ts";
import { actWaitSeconds, actWhenIdle, busyReason, showsTurn } from "./idle.ts";
import { blockedProblems, type LifecycleReport, lifecycleReport } from "./lifecycleReport.ts";
import { observeSessions, readProcesses } from "./observation.ts";
import { isStopped } from "./plan.ts";
import { archiveWarning, endOnce, isFinished, removeFinished } from "./task.ts";
import { LifecycleBusy, withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

/** How long the frontend's exit may take, and then SIGTERM. */
const STEP_MS = 10000;
/** How long the system may take to end a killed process. */
const KILL_MS = 5000;
/** How often the exit keys are sent. */
const KEYS_MS = 2000;
const POLL_MS = 250;
/** How long tmux may take to show that the process of a pane ended. */
const CLOSE_MS = 2000;

export interface StopResult extends Pick<Session, "address" | "harness" | "name" | "problemCode"> {
  state: "stopped" | "scheduled" | "blocked";
  action?: "already-stopped";
  /** The step that ended the frontend. */
  endedBy?: "exit" | "sigterm" | "sigkill" | "archive";
  /** `--now` interrupted a turn. */
  interrupted?: true;
  /** With `--now`, the prompt of Claude, Codex or Pi held text that was not submitted. */
  draftLost?: true;
  reason?: string | undefined;
  /** The pane that the session left was closed, and with it its window unless that has other panes. */
  paneClosed?: true;
  /** Its one-off work is finished, so it and its address were removed. */
  removed?: true;
  /** Why it was not removed. */
  removeReason?: string;
  /** Why the Codex conversation of a removed session was not archived, and what to do. */
  archiveReason?: string;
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
    if (harness === "codex" || harness === "pi") {
      const { draft, text } = viewEditor(ports.tmux, harness, pane);
      return { busy: showsTurn(harness, text), draft: draft === true, dialog: draft === null };
    }
    const text = ports.tmux(["capture-pane", "-p", "-t", pane]);
    return { busy: showsTurn(harness, text), draft: false, dialog: false };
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
  readonly #now: boolean;
  #snapshot: { at: number; all: ProcessInfo[] } | undefined;

  /** Without NOW, a session whose turn begins before it ends goes on. */
  constructor(context: SessionContext, now: boolean) {
    this.#context = context;
    this.#now = now;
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

  /** Wait up to TIMEOUT-MS until PROBE gives a value. EACH runs after every probe without one. */
  async #until<T>(timeoutMs: number, probe: () => T | null, each = () => {}): Promise<T | null> {
    const { now, sleep } = this.#context.ports;
    const deadline = now() + timeoutMs;
    for (;;) {
      const value = probe();
      if (value !== null || now() >= deadline) {
        return value;
      }
      each();
      // eslint-disable-next-line no-await-in-loop
      await sleep(POLL_MS);
    }
  }

  /** Whether SESSION, which was idle, runs a turn or holds a draft now. */
  #resumed(session: Session): boolean {
    const { busy, draft } = show(this.#context, session);
    return busy || draft;
  }

  /**
   * Press the exit keys until the frontend ends. CLEAN is an idle, empty prompt. Null when the
   * frontend still runs.
   */
  #exit(session: Session, clean: boolean): Promise<"ended" | "resumed" | null> {
    const { now } = this.#context.ports;
    let next = now();
    let clear = !clean;
    return this.#until(
      STEP_MS,
      () =>
        this.#frontend(session)
          ? !this.#now && this.#resumed(session)
            ? "resumed"
            : null
          : "ended",
      () => {
        if (now() >= next) {
          next = now() + KEYS_MS;
          // C-c ends a turn, a dialog or a draft. C-d twice exits at an empty prompt.
          for (const key of [...(clear ? ["C-c"] : []), "C-d", "C-d"]) {
            press(this.#context, session, key);
          }
          clear = this.#now;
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
    return (await this.#until(timeoutMs, () => (this.#frontend(session) ? null : true))) === true;
  }

  async #stop(
    planned: Session,
    label: Pick<Session, "address" | "harness" | "name">,
  ): Promise<StopResult | null> {
    const session = target(planned);
    const blocked = (reason: string): StopResult => ({ ...label, state: "blocked", reason });
    if (isStopped(session)) {
      const stopped: StopResult = { ...label, state: "stopped", action: "already-stopped" };
      // A frontend that crashed, or an earlier stop, can leave its turn running.
      return this.#endTurn(stopped, session);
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
    const { busy, dialog, draft } = show(this.#context, session);
    const { conversation } = frontend;
    if (session.harness === "pi" && !this.#now && (busy || draft)) {
      return null;
    }
    // Pi's exit keys depend on the user's key bindings, and it ends cleanly on SIGTERM.
    const exited =
      session.pane && session.harness !== "pi"
        ? await this.#exit(session, !busy && !draft && !dialog)
        : null;
    if (exited === "resumed") {
      return null;
    }
    const endedBy = exited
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
      ...(busy ? { interrupted: true } : {}),
      ...(draft ? { draftLost: true } : {}),
    };
    return this.#endTurn(stopped, session);
  }

  /** Archive a Pi Roam session, which ends its worker and its wakes. Null when it is busy again. */
  #archive(
    { conversation, problemCode, reason, state }: Session,
    label: Pick<Session, "address" | "harness" | "name">,
  ): StopResult | null {
    const { ports, settings } = this.#context;
    if (state !== "live") {
      return { ...label, state: "blocked", reason, ...(problemCode ? { problemCode } : {}) };
    }
    const { archived, interrupted } = piRoam(ports, settings, {
      op: "archive",
      session: conversation,
      ifIdle: !this.#now,
    });
    return archived === false
      ? null
      : {
          ...label,
          state: "stopped",
          endedBy: "archive",
          ...(interrupted === true ? { interrupted } : {}),
        };
  }

  /**
   * With `--now`, interrupt the turn of a Codex session. Codex runs turns in its app server, where
   * they outlive the frontend.
   */
  async #endTurn(stopped: StopResult, { conversation, harness }: Session): Promise<StopResult> {
    if (!this.#now || harness !== "codex") {
      return stopped;
    }
    const { ports, sessionList } = this.#context;
    try {
      const interrupt = ports.codexInterrupt ?? interruptCodexTurn;
      return (await interrupt(codexSocket(sessionList), conversation))
        ? { ...stopped, interrupted: true }
        : stopped;
    } catch (error) {
      return stopped.action && error instanceof CodexUnreachable
        ? stopped
        : { ...stopped, turnReason: errorMessage(error) };
    }
  }

  /** Null when SESSION is busy again. */
  async run(session: Session): Promise<StopResult | null> {
    const { address, harness, name } = session;
    const label = { name, address, harness };
    try {
      const result = await this.#stop(session, label);
      // The user, not the kit, archived a Pi Roam session that had stopped already.
      if (result?.state === "stopped" && (harness === "codex" || result.endedBy)) {
        recordAct(this.#context.stateDir, session, "stopped");
      }
      return result;
    } catch (error) {
      return { ...label, state: "blocked", reason: errorMessage(error) };
    }
  }
}

/** Why an idle Pi Roam SESSION waits, or null: an archive would close what it asked the user. */
function askedReason({ ports, settings }: SessionContext, session: Session): string | null {
  const { conversation, harness, state } = session;
  return harness === "pi-roam" &&
    state === "live" &&
    piRoam(ports, settings, { op: "asks", session: conversation }).asks === true
    ? PROMPT_REASONS.question
    : null;
}

/** Stop the sessions NAMES at the same time, under the lifecycle lock of the caller. */
export async function stopSessions(
  context: SessionContext,
  names: string[],
  now: boolean,
): Promise<StopResult[]> {
  const { ports, sessionList, settings } = context;
  const stopper = new Stopper(context, now);
  const sessions = observeSessions(sessionList, settings, ports, names);
  const stopped = await Promise.all(sessions.map((session) => stopper.run(session)));
  return stopped.filter((result) => result !== null);
}

/**
 * End the running Claude session NAME that the user archived, under the lifecycle lock of the caller, so
 * that a start launches it again: its Remote Control does not come back by itself. Throws when it
 * cannot be ended now.
 */
export async function endArchived(context: SessionContext, name: string): Promise<void> {
  const { ports, sessionList, settings } = context;
  const entry = sessionEntry(sessionList, name);
  const [session] = observeSessions(sessionList, settings, ports, [name]);
  if (!session || isStopped(session) || !archivedOf(context, [name]).has(name)) {
    return;
  }
  const busy = await busyReason(context, target(session));
  const [ended] = busy === null ? await stopSessions(context, [name], false) : [];
  if (ended?.state !== "stopped") {
    throw new Error(
      `It is archived and still runs. ${busy ?? ended?.reason ?? "A turn began"}. Run ${restartCommand(entry)}, ` +
        "which waits until it is idle",
    );
  }
}

/**
 * Close the pane that each of the sessions STOPPED left, under the lifecycle lock of the caller. tmux
 * closes a window with its last pane. A pane whose shell goes on is the user's own.
 */
async function closePanes(
  { ports, sessionList, settings }: SessionContext,
  stopped: StopResult[],
): Promise<StopResult[]> {
  const closed = new Set<string>();
  let left = stopped
    .filter(({ harness, state }) => state === "stopped" && harness !== "pi-roam")
    .map(({ name }) => name);
  for (const deadline = ports.now() + CLOSE_MS; left.length;) {
    const sessions = observeSessions(sessionList, settings, ports, left);
    for (const { name, pane, shell, state } of sessions) {
      if (state === "dead" && pane && !shell) {
        try {
          ports.tmux(["kill-pane", "-t", pane]);
          closed.add(name);
        } catch {
          // The user closed it meanwhile.
        }
      }
    }
    // tmux can still show the pane of a process that just ended as running.
    left = sessions.filter(({ state }) => state === "blocked").map(({ name }) => name);
    if (left.length === 0 || ports.now() >= deadline) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop
    await ports.sleep(POLL_MS);
  }
  return stopped.map((result) =>
    closed.has(result.name) ? { ...result, paneClosed: true } : result,
  );
}

/** Remove those of the sessions STOPPED whose one-off work is finished. */
async function removeAllFinished(
  context: SessionContext,
  stopped: StopResult[],
): Promise<StopResult[]> {
  const results: StopResult[] = [];
  for (const result of stopped) {
    try {
      const removed =
        // eslint-disable-next-line no-await-in-loop -- each removal writes the registry
        result.state === "stopped" ? await removeFinished(context, result.name) : null;
      results.push(removed ? { ...result, ...removed, removed: true } : result);
    } catch (error) {
      results.push({ ...result, removeReason: errorMessage(error) });
    }
  }
  return results;
}

/** RESULTS by the names of their sessions. */
export const byName = <S extends { name: string }>(results: S[]): Map<string, S> =>
  new Map(results.map((result) => [result.name, result]));

/** A problem for each of SESSIONS whose Codex turn was not interrupted. */
export const turnProblems = (sessions: StopResult[]): Problem[] =>
  sessions.flatMap((session) =>
    session.turnReason === undefined
      ? []
      : [
          problem(
            "codex-turn-not-interrupted",
            `a turn can still run in the Codex app server: ${session.turnReason}`,
            sessionLabel(session),
          ),
        ],
  );

/** A problem for each of SESSIONS that was not removed with its finished work. */
const removeProblems = (sessions: StopResult[]): Problem[] =>
  sessions.flatMap((session) =>
    session.removeReason === undefined
      ? []
      : [
          problem(
            "session-not-removed",
            `stopped, but not removed: ${session.removeReason}. ` +
              `Run session stop ${sessionArgs(session)} again`,
            sessionLabel(session),
          ),
        ],
  );

/** A warning for each of SESSIONS whose Codex conversation was not archived with its removal. */
const archiveWarnings = (sessions: StopResult[]): Problem[] =>
  sessions.flatMap((session) =>
    session.archiveReason === undefined ? [] : [archiveWarning(session, session.archiveReason)],
  );

/** Stop the managed runner of ROOT, which waits for the deliveries that run. */
export const stopRunnerOf = ({ dk, env = process.env }: Ports, root: string): RunnerResult =>
  stopManagedRunner({ dk: dk ?? workspaceDk(root, stopCommandTimeout), env }, root);

/** Whether a command that ends sessions stops the runner with them. */
export const stopsRunner = (request: StopRequest, settings: WorkspaceSettings): boolean =>
  request.all && settings.deliveryManaged;

type Finished = Pick<LifecycleReport, "detachedOutput" | "problems" | "runner" | "wakes">;

interface Ending<S> {
  /** Act on idle sessions; see actWhenIdle. */
  act: (context: SessionContext, names: string[]) => Promise<Map<string, S | StopResult>>;
  /**
   * Whether the session NAME no longer has to end. The command then acts on it at once, and otherwise
   * waits for as long as it is busy.
   */
  returned?: (context: SessionContext, name: string) => Promise<boolean>;
  /**
   * Finish the command once each of the sessions NAMES has its result. OWN is whether the caller's
   * session, which is not among them, follows. See `together` for HELD.
   */
  finish: (names: string[], own: boolean, held: boolean) => Promise<Finished>;
  /**
   * With --all, end no session before all are idle. When one stays busy, HELD is true, each goes on and the
   * wakes are as before.
   */
  together?: boolean;
}

/**
 * End each session that REQUEST selects as `act` does, once it is idle. The caller's own session
 * would end the command with its turn, so a detached process runs VERB for it. That starts last, so
 * that neither waits for a lock that the other one holds, or for a turn that this command keeps
 * running.
 */
export async function endSessions<S extends SessionIdentity & { name: string; state?: string }>(
  context: SessionContext,
  verb: "restart" | "stop",
  request: StopRequest,
  { act, finish, returned, together = false }: Ending<S>,
): Promise<LifecycleReport<SessionIdentity & { state?: string }>> {
  const { ports, sessionList, settings } = context;
  const { root } = sessionList;
  const names =
    verb === "restart"
      ? startableSessions(ports, sessionList, settings, request)
      : selectedSessions(sessionList, request);
  const selected = observeSessions(sessionList, settings, ports, names);
  const own = callersOf(context, selected.map(target));
  if (own.length) {
    // Nothing changes when the rest of the command could not run.
    detachedCli(ports, root);
  }
  const wakesWerePaused = ports.coordination.wakesPaused();
  if (request.all) {
    // No wake begins a turn while the command waits.
    await withWorkspaceLifecycle(context, () => ports.coordination.setWakesPaused(true));
  }
  const labelOf = (name: string) => {
    const { address, harness } = sessionEntry(sessionList, name);
    return { name, address, harness };
  };
  const blocked = (name: string, reason: string): StopResult => ({
    ...labelOf(name),
    state: "blocked",
    reason,
  });
  const others = names.filter((name) => !own.includes(name));
  const waitsForAll = together && request.all && !request.now;
  let ended = false;
  const results: (S | StopResult)[] = await actWhenIdle(ports, settings, others, {
    ...(request.now
      ? {}
      : {
          look: async (now: SessionContext, session: Session) =>
            // A read that fails does not end the wait: `act` reads again.
            (await returned?.(now, session.name).catch(() => false))
              ? null
              : // A job that a finished session left, such as a server, would keep it for good.
                ((await busyReason(now, target(session), { jobs: returned === undefined })) ??
                askedReason(now, session)),
        }),
    patient: returned !== undefined,
    together: waitsForAll,
    act: (current, idle) => {
      ended = true;
      return act(current, idle);
    },
    leave: (name, reason, busy) =>
      blocked(
        name,
        busy ? `${reason}. It keeps running. Use --now to ${verb} it without waiting` : reason,
      ),
  });
  const held = waitsForAll && !ended && results.some((result) => result.state === "blocked");
  if (held && !wakesWerePaused) {
    await withWorkspaceLifecycle(context, () => ports.coordination.setWakesPaused(false));
  }
  const finished = await finish(others, own.length > 0, held);
  const sessions = byName<SessionIdentity & { name: string; state?: string }>(results);
  let { detachedOutput } = finished;
  for (const name of own) {
    if (held) {
      sessions.set(name, blocked(name, "Another session stayed busy"));
      continue;
    }
    try {
      detachedOutput = runDetachedFor(context, verb, name, request.now ? ["--now"] : []);
      sessions.set(name, { ...labelOf(name), state: "scheduled" });
    } catch (error) {
      sessions.set(name, blocked(name, errorMessage(error)));
    }
  }
  const all = names.map((name) => sessions.get(name)!);
  return {
    ...finished,
    ...(detachedOutput ? { detachedOutput } : {}),
    sessions: all,
    problems: [...blockedProblems(all, finished.runner), ...finished.problems],
  };
}

/**
 * Pass the lead of each archived session of STOPPED to the first other session of its role that is
 * live. Without one the lead stays, and the messages of the role wait.
 */
async function passLeads(
  { ports, settings }: SessionContext,
  stopped: StopResult[],
): Promise<{ leads: LeadChange[]; problems: Problem[] }> {
  const leads: LeadChange[] = [];
  const problems: Problem[] = [];
  const sessionList = ports.coordination.sessionList();
  const archivedAmong = (names: string[]) => archivedOf({ ports, sessionList, settings }, names);
  const ended = stopped
    .filter(({ name, state }) => state === "stopped" && sessionList.sessions[name]?.lead === true)
    .map(({ name }) => name);
  for (const name of archivedAmong(ended)) {
    const { address } = sessionEntry(sessionList, name);
    const others = roleEntry(sessionList, address).sessions.filter((other) => other !== name);
    const left = archivedAmong(others);
    const next = observeSessions(sessionList, settings, ports, others).find(
      (session) => session.state === "live" && !left.has(session.name),
    );
    if (next) {
      try {
        // eslint-disable-next-line no-await-in-loop -- each change writes the registry
        leads.push(...(await ports.coordination.setLead([address], next.harness)));
      } catch (error) {
        const reason = `the lead of the role did not change: ${errorMessage(error)}`;
        problems.push(problem("lead-not-changed", reason, address));
      }
    }
  }
  return { leads, problems };
}

/** Have a detached process stop the archived session NAME of ROOT once it is idle, if it still is archived. */
export function scheduleStop(ports: Ports, root: string, name: string): void {
  runDetachedFor(requestContext(ports, { root }), "stop", name, [], WHILE_ARCHIVED);
}

/**
 * Why a stop that was scheduled with MARK no longer ends the session ENTRY, or null. Its reason can end
 * while the stop waits: the user returns to an archived session, or a finished one gets its item again.
 */
async function returnReason(
  context: SessionContext,
  entry: SessionEntry,
  mark: string | undefined,
): Promise<string | null> {
  if (mark === WHILE_ARCHIVED && !archivedOf(context, [entry.name]).has(entry.name)) {
    return "The session is no longer archived. It keeps running";
  }
  return mark === WHILE_FINISHED && !(await isFinished(context, entry))
    ? "The session has its work again. It keeps running"
    : null;
}

/**
 * End the sessions that REQUEST selects. The scheduled stop of a finished session leaves it to an earlier
 * one that still waits.
 */
export async function runStop(ports: Ports, request: StopRequest): Promise<Report> {
  const context = requestContext(ports, request);
  const mark = (ports.env ?? process.env)[DETACHED];
  if (mark !== WHILE_FINISHED) {
    return endSelected(context, request, mark);
  }
  // It was scheduled for one session.
  const [name] = selectedSessions(context.sessionList, request);
  const { address, harness } = sessionEntry(context.sessionList, name!);
  const waited: StopResult = {
    address,
    harness,
    name: name!,
    reason: "Another process already waits to end it",
    state: "scheduled",
  };
  return (
    (await endOnce(context.stateDir, name!, () => endSelected(context, request, mark))) ??
    lifecycleReport({
      problems: [],
      runner: null,
      sessions: [waited],
      wakes: null,
    })
  );
}

async function endSelected(
  context: SessionContext,
  request: StopRequest,
  mark: string | undefined,
): Promise<Report> {
  const { ports, settings } = context;
  const stopped: StopResult[] = [];
  const report = await endSessions<StopResult>(context, "stop", request, {
    ...(mark === WHILE_FINISHED
      ? {
          returned: async (now: SessionContext, name: string) =>
            (await returnReason(now, sessionEntry(now.sessionList, name), mark)) !== null,
        }
      : {}),
    act: async (current, names) => {
      const { sessionList } = current;
      const returned: StopResult[] = [];
      const unread = new Set<string>();
      for (const entry of names.map((name) => sessionEntry(sessionList, name))) {
        let reason: string | null;
        try {
          // eslint-disable-next-line no-await-in-loop
          reason = await returnReason(current, entry, mark);
        } catch {
          // Unknown for now, so it has no result and the wait goes on.
          unread.add(entry.name);
          continue;
        }
        if (reason !== null) {
          const { address, harness, name } = entry;
          returned.push({ address, harness, name, reason, state: "blocked" });
        }
      }
      const left = byName(returned);
      const others = names.filter((name) => !left.has(name) && !unread.has(name));
      const ended = await stopSessions(current, others, request.now);
      const closed = await closePanes(current, ended);
      const results = [...returned, ...(await removeAllFinished(current, closed))];
      stopped.push(...results);
      return byName(results);
    },
    together: true,
    finish: async (_names, _own, held) => ({
      // After the sessions, because it waits for the deliveries that run.
      runner:
        stopsRunner(request, settings) && !held
          ? await withWorkspaceLifecycle(
              context,
              async () => stopRunnerOf(ports, request.root),
              actWaitSeconds(ports),
            ).catch(blockedRunner)
          : null,
      wakes: request.all ? { paused: ports.coordination.wakesPaused() } : null,
      problems: [...turnProblems(stopped), ...removeProblems(stopped)],
    }),
  });
  const { leads, problems } = await passLeads(context, stopped);
  return lifecycleReport({
    ...report,
    ...(leads.length ? { leads } : {}),
    problems: [...report.problems, ...problems],
    warnings: archiveWarnings(stopped),
  });
}

/** The runner that ERROR, another command that changes sessions, kept from a change. */
export function blockedRunner(error: unknown): RunnerResult {
  if (!(error instanceof LifecycleBusy)) {
    throw error;
  }
  return { action: "blocked", reason: error.message };
}
