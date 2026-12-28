// `session restart`: stop sessions as `stop` does, and then start the same ones.
import { errorMessage } from "../../core/errors.ts";
import { assertNotifyAddresses, type RunnerResult } from "../delivery/deliveryRunner.ts";
import { setRoamDefaults } from "../pi/roam.ts";
import { type Problem, problem } from "../problems.ts";
import type { Report } from "../report.ts";
import { sessionEntry } from "../sessionList.ts";
import type { Ports, StartResult, StopRequest } from "../types.ts";
import { kitCommand } from "../workspace.ts";
import { archivedWarnings, startableSessions } from "./archived.ts";
import { requestContext, type SessionContext } from "./context.ts";
import { actWaitSeconds } from "./idle.ts";
import { blockedProblems, type LifecycleReport, lifecycleReport } from "./lifecycleReport.ts";
import { settleWakes, startRunnerOf, startSessions } from "./start.ts";
import {
  blockedRunner,
  byName,
  endSessions,
  type StopResult,
  stopRunnerOf,
  stopSessions,
  stopsRunner,
  turnProblems,
} from "./stop.ts";
import { updateHarnesses } from "./update.ts";
import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

/** Whether PROBLEM is that of a session or runner that the report has as blocked. */
const isBlocked = ({ code, subject }: Problem, sessions: StartResult[]): boolean =>
  blockedProblems(sessions, null).some((found) => found.code === code && found.subject === subject);

class Restart {
  readonly #context: SessionContext;
  readonly #request: StopRequest;
  readonly #problems: Problem[] = [];
  /** A session did not start. */
  #blocked = false;
  #detachedOutput: string | undefined;

  constructor(context: SessionContext, request: StopRequest) {
    this.#context = context;
    this.#request = request;
  }

  run() {
    return endSessions<StartResult>(this.#context, "restart", this.#request, {
      act: (context, names) => this.#act(context, names),
      finish: (names, own) => this.#finish(names, own),
    });
  }

  /** Stop the sessions NAMES and start those that ended, under the lock of the caller. */
  async #act(
    context: SessionContext,
    names: string[],
  ): Promise<Map<string, StartResult | StopResult>> {
    const stopped = await stopSessions(context, names, this.#request.now);
    this.#problems.push(...turnProblems(stopped));
    const results = byName<StartResult | StopResult>(stopped);
    const ended = stopped.filter(({ state }) => state === "stopped");
    // A start without a selection would take the whole workspace.
    if (!ended.length) {
      return results;
    }
    const started = await this.#start(
      context,
      ended.map(({ name }) => name),
    );
    this.#blocked ||= started.sessions.some(({ state }) => state === "blocked");
    this.#detachedOutput ??= started.detachedOutput;
    // endSessions reports the blocked sessions.
    this.#problems.push(...started.problems.filter((found) => !isBlocked(found, started.sessions)));
    for (const session of started.sessions) {
      const { draftLost, endedBy, interrupted } = ended.find(({ name }) => name === session.name)!;
      results.set(session.name, {
        ...session,
        ...(endedBy ? { endedBy } : {}),
        ...(interrupted ? { interrupted } : {}),
        ...(draftLost ? { draftLost } : {}),
      });
    }
    return results;
  }

  #start({ ports, sessionList, settings }: SessionContext, names: string[]) {
    const { all, root } = this.#request;
    const request = { addresses: [], names, root, trust: [] };
    return startSessions(ports, settings, request, "restart").catch((error: unknown) => {
      const sessions = names.map((name) => sessionEntry(sessionList, name));
      const starts = [...new Set(sessions.map(({ harness }) => harness))].map((harness) => {
        const own = sessions.filter((session) => session.harness === harness);
        return ["session start", ...own.map(({ address }) => address), "--harness", harness];
      });
      const commands = (all ? [["session start"]] : starts).map((start) =>
        kitCommand(root, ports, start.join(" ")),
      );
      throw new Error(
        `The sessions were stopped, but the start failed: ${errorMessage(error)}. ` +
          `Run ${commands.join(" and ")}`,
        { cause: error },
      );
    });
  }

  /** Restart the runner and resume the wakes, once the restarts of the sessions NAMES ended. */
  async #finish(names: string[], own: boolean) {
    const { ports, settings } = this.#context;
    const { all, root } = this.#request;
    const report = (runner: RunnerResult | null, wakes: LifecycleReport["wakes"]) => ({
      runner,
      wakes,
      problems: this.#problems,
      ...(this.#detachedOutput ? { detachedOutput: this.#detachedOutput } : {}),
    });
    const restartsRunner = stopsRunner(this.#request, settings);
    const paused = ports.coordination.wakesPaused();
    if (!all && !names.length) {
      return report(null, null);
    }
    if (!restartsRunner && (own || !paused)) {
      return report(null, this.#heldWakes(paused, own));
    }
    try {
      return await withWorkspaceLifecycle(
        this.#context,
        async () => {
          const ended = restartsRunner ? stopRunnerOf(ports, root) : null;
          // The runner can run although its stop was not verified.
          this.#problems.push(...blockedProblems([], ended));
          const runner = restartsRunner ? startRunnerOf(ports, root, settings) : null;
          if (own) {
            return report(runner, this.#heldWakes(paused, own));
          }
          const blocked = this.#blocked;
          const settled = await settleWakes(ports, root, settings, {
            blocked,
            names,
            paused,
            runner,
          });
          this.#problems.push(...settled.problems);
          return report(runner, settled.wakes);
        },
        actWaitSeconds(ports),
      );
    } catch (error) {
      const runner = blockedRunner(error);
      const { reason } = runner;
      if (paused) {
        this.#problems.push(problem("wakes-not-resumed", `not resumed: ${reason}`, "wakes"));
      }
      return report(restartsRunner ? runner : null, { paused, resumed: false, reason });
    }
  }

  /** The wakes that this command leaves as they are. A restart of the caller resumes them. */
  #heldWakes(paused: boolean, own: boolean) {
    const reason = "They resume once this session has restarted";
    return { paused, resumed: false, ...(paused && own ? { reason } : {}) };
  }
}

/** Stop the sessions that REQUEST selects, and start the same ones, each once it is idle. */
export async function runRestart(ports: Ports, request: StopRequest): Promise<Report> {
  const context = requestContext(ports, request);
  // The start refuses these too, but only once the sessions have ended.
  assertNotifyAddresses(context.sessionList, context.settings.deliveryNotify);
  const { sessionList, settings } = context;
  // Before the sessions end, so that they are away only for the restart.
  const updates = await updateHarnesses(
    ports,
    settings,
    sessionList,
    startableSessions(ports, sessionList, settings, request).map(
      (name) => sessionEntry(sessionList, name).harness,
    ),
  );
  const report = await new Restart(context, request).run();
  const warnings = [
    ...updates,
    ...archivedWarnings(ports, settings, request),
    ...setRoamDefaults(ports, sessionList, settings, report.sessions),
  ];
  return lifecycleReport({ ...report, warnings });
}
