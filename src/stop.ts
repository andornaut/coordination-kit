// `workspace-kit stop`: end sessions within a bounded time, by the client's own exit, then SIGTERM, then
// SIGKILL. The membership and the conversation stay, so the next start resumes them.
import { resolve } from "node:path";

import { CHANNEL_SERVER, viewPane } from "./claude-pane.ts";
import { interruptCodexTurn } from "./codex-thread.ts";
import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import { errorMessage, readCrewList, selectedSessions } from "./coordination-cli.ts";
import { stopCommandTimeout, stopManagedRunner, workspaceDk } from "./delivery-runner.ts";
import { namePrompt } from "./pane-prompt.ts";
import { problem } from "./problems.ts";
import {
  type GroupingContext,
  groupingContext,
  ownsCaller,
  runDetached,
} from "./session-grouping.ts";
import { observeSessions, processes } from "./session-observation.ts";
import { resumeLock } from "./sessions.ts";
import { blockedProblems, formatReport } from "./start.ts";
import type { Ports, ProcessInfo, Request, Session } from "./types.ts";
import { withWorkspaceLifecycle, workspaceWakeControl } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

/** How long the client's exit, and then SIGTERM, may take. */
const STEP_MS = 10000;
/** How long the system may take to end a killed process. */
const KILL_MS = 5000;
/** How often the exit keys are sent. */
const KEYS_MS = 2000;
const POLL_MS = 250;

interface StopResult extends Pick<Session, "crew" | "harness" | "name" | "problemCode"> {
  state: "stopped" | "blocked";
  action?: "already-stopped";
  /** The step that ended the frontend. */
  endedBy?: "exit" | "sigterm" | "sigkill";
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

function show({ ports }: GroupingContext, { harness, pane }: Session): Shown {
  if (!pane) {
    return { busy: false, draft: false, dialog: false };
  }
  try {
    if (harness === "claude") {
      const { busy, obstacle, typed } = viewPane(ports.tmux, pane, CHANNEL_SERVER);
      return { busy, draft: Boolean(typed), dialog: obstacle !== null };
    }
    const text = ports.tmux(["capture-pane", "-p", "-t", pane]);
    return { busy: /\besc to interrupt\b/i.test(text), draft: false, dialog: false };
  } catch {
    return { busy: false, draft: false, dialog: false };
  }
}

/** Send KEY while the harness runs in the foreground of its pane outside copy mode. */
function press({ ports }: GroupingContext, { harness, pane }: Session, key: string): void {
  const running =
    harness === "mistral"
      ? "#{||:#{==:#{pane_current_command},vibe},#{==:#{pane_current_command},vibe-rs}}"
      : `#{==:#{pane_current_command},${harness}}`;
  try {
    ports.tmux([
      "if-shell",
      "-F",
      "-t",
      String(pane),
      `#{&&:${running},#{==:#{pane_in_mode},0}}`,
      `send-keys -t ${pane} ${key}`,
    ]);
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
  readonly #context: GroupingContext;
  readonly #turnMs: number;
  #snapshot: { at: number; all: ProcessInfo[] } | undefined;

  constructor(context: GroupingContext, turnMs: number) {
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
      const read = ports.processes ?? (() => processes("/proc", crewList.codexControlSocket));
      this.#snapshot = { at, all: read() };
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
      return { ...label, state: "stopped", action: "already-stopped" } satisfies StopResult;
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
      session.pane && (await this.#exit(session, idle && !draft && !dialog))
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

  /** Codex runs turns in its app server, where they outlive the frontend. */
  async #endTurn(stopped: StopResult, conversation: string): Promise<StopResult> {
    const { crewList, ports } = this.#context;
    const result = {
      ...stopped,
      itemsFree: "Within 90 seconds, when the Codex app server has unloaded the conversation",
    };
    try {
      if (crewList.codexControlSocket === null) {
        throw new Error("crew list reports no Codex control socket");
      }
      const interrupt = ports.codexInterrupt ?? interruptCodexTurn;
      return (await interrupt(crewList.codexControlSocket, conversation))
        ? { ...result, interrupted: true }
        : result;
    } catch (error) {
      return { ...result, turnReason: errorMessage(error) };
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

export async function main(
  ports: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const request = parseCommand(["stop", ...argv]);
  if (request.help) {
    (ports.output ?? console.log)(helpText("stop"));
    return EXIT_OK;
  }
  return runStop(ports, request);
}

/** Run a parsed `stop` and return its exit code. */
export async function runStop(ports: Ports, request: Request): Promise<number> {
  const env = ports.env ?? process.env;
  const root = workspaceRoot(env, request);
  const settings = readWorkspaceSettings(root, ports.readFile);
  const crewList = readCrewList(ports, root);
  const context = groupingContext(ports, settings, crewList);
  const names = selectedSessions(crewList, request);
  const selected = observeSessions(crewList, settings, ports, names);
  if (selected.some((session) => ownsCaller(context, session))) {
    // The stop would end its own command with the turn that runs it.
    runDetached(context.ports.tmux, root, [
      "stop",
      ...(request.all ? ["--all"] : names),
      ...(request.now ? ["--now"] : []),
    ]);
    const scheduled = selected.map(({ crew, harness, name }) => ({
      name,
      crew,
      harness,
      state: "scheduled",
    }));
    (ports.output ?? console.log)(formatReport(scheduled, null, null, []));
    return EXIT_OK;
  }
  return withWorkspaceLifecycle(context, () =>
    resumeLock(resolve(context.stateDir, "session-resume.lock"), async () => {
      if (request.all) {
        await workspaceWakeControl(root, ports).set!(true);
      }
      const stopper = new Stopper(context, request.now ? 0 : settings.stopTimeoutSeconds * 1000);
      const report = await Promise.all(
        observeSessions(crewList, settings, ports, names).map((session) => stopper.run(session)),
      );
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
                  `${name}: a turn can still run in the Codex app server: ${turnReason}`,
                  name,
                ),
              ],
        ),
      ];
      (ports.output ?? console.log)(
        formatReport(report, runner, request.all ? { paused: true } : null, problems),
      );
      return problems.length ? EXIT_PROBLEMS : EXIT_OK;
    }),
  );
}
