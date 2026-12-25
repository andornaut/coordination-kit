// `workspace-kit regroup`: put live sessions under their group in the Claude or Codex app, without a restart.
import { EXIT_OK, EXIT_PROBLEMS } from "./command-line.ts";
import {
  crewCheck,
  pendingQuestionSessions,
  selectedSessions,
  sessionEntry,
  workOf,
} from "./coordination-cli.ts";
import { namePrompt } from "./pane-prompt.ts";
import { type Problem, problem } from "./problems.ts";
import { printReport } from "./report.ts";
import { requestContext, type SessionContext } from "./session-context.ts";
import {
  detachedOutput,
  groupingFor,
  isStranded,
  ownsCaller,
  readLastRegroup,
  recordRegroup,
  scheduleRegroup,
} from "./session-grouping.ts";
import { instructMoved, NOT_RUNNING, unsentProblems } from "./session-launch.ts";
import { isStopped } from "./session-plan.ts";
import type {
  Group,
  Harness,
  Ports,
  Regrouped,
  Request,
  Session,
  StartupMessage,
} from "./types.ts";
import { errorMessage } from "./values.ts";
import { withWorkspaceLifecycle } from "./workspace-lifecycle.ts";

/** How long a scheduled regroup waits for its session to be idle. */
const IDLE_WAIT_MS = 600000;
const IDLE_POLL_MS = 5000;
/** How many sessions are regrouped at once. Each poll reads the whole process table. */
const CONCURRENCY = 4;
/** How long a scheduled regroup waits for another Workspace Kit command. */
const LOCK_WAIT_SECONDS = 60;

interface Outcome extends Regrouped {
  /** The startup instructions of a session that was outside its working directory. */
  startupMessage?: StartupMessage;
}

interface Result extends Outcome {
  name: string;
  harness: Harness;
}

/** Run ACTION on each of ITEMS, CONCURRENCY at a time. The results keep the order of ITEMS. */
async function pooled<T, R>(items: T[], action: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      // eslint-disable-next-line no-await-in-loop
      results[index] = await action(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}

const failure = (reason: string): Regrouped => ({
  action: "failed",
  reason,
  group: { state: "unverified", directory: null, reason },
});

class Regroup {
  readonly #context: SessionContext;

  constructor(context: SessionContext) {
    this.#context = context;
  }

  /** Hold the lock that start and stop hold, so that no two commands type in one pane. */
  locked<T>(action: () => Promise<T>, waitSeconds?: number): Promise<T> {
    return withWorkspaceLifecycle(this.#context, action, waitSeconds);
  }

  /** Why the live SESSION cannot be regrouped now, or null. */
  async #obstacle(session: Session): Promise<string | null> {
    const obstacle = await groupingFor(session.harness).obstacle(this.#context, session);
    if (obstacle) {
      return obstacle;
    }
    const { crewList, ports } = this.#context;
    return pendingQuestionSessions(ports, crewList.root).has(session.name)
      ? "The session has a pending question"
      : null;
  }

  async #regroup(name: string, schedule: boolean): Promise<Outcome> {
    const session = this.#context.observe(name);
    if (!session || isStopped(session)) {
      const reason = NOT_RUNNING;
      return { action: "unchanged", reason, group: { state: "none", directory: null, reason } };
    }
    const skipped = (reason: string, group: Group): Regrouped => ({
      action: "skipped",
      reason,
      group,
    });
    const stranded = isStranded(session);
    if (session.state !== "live" && !stranded) {
      const reason =
        namePrompt(this.#context.ports.tmux, session).reason ?? "The session could not be verified";
      return skipped(reason, { state: "unverified", directory: null, reason });
    }
    const group = await groupingFor(session.harness).inspect(this.#context, session);
    if (group.state !== "unverified" && !stranded) {
      return { action: "unchanged", ...(group.reason ? { reason: group.reason } : {}), group };
    }
    if (schedule && ownsCaller(this.#context, [session])) {
      scheduleRegroup(this.#context.ports.tmux, this.#context.crewList.root, name);
      const reason = "This session runs the command, so it is regrouped once it is idle";
      return { action: "scheduled", reason, group };
    }
    const obstacle = await this.#obstacle(session);
    if (obstacle) {
      return skipped(obstacle, group);
    }
    if (this.#context.current(name) === null) {
      return skipped("The session's record changed; retry regroup", group);
    }
    const applied = await groupingFor(session.harness).apply(this.#context, session);
    if (!stranded || this.#context.observe(name)?.state !== "live") {
      return applied;
    }
    // An interrupted start did not send them.
    const { crewList, ports } = this.#context;
    const check = crewCheck(ports, crewList.root, [session.crew]);
    return {
      reason: "The session was outside its working directory and moved there",
      ...applied,
      startupMessage: await instructMoved(this.#context, name, workOf(check, name), "move"),
    };
  }

  /** Regroup the session NAME. With SCHEDULE, a detached process regroups the caller's own session. */
  async run(name: string, schedule: boolean): Promise<Result> {
    try {
      return this.#finish(name, await this.#regroup(name, schedule));
    } catch (error) {
      return this.fail(name, error);
    }
  }

  fail(name: string, error: unknown): Result {
    return this.#finish(name, failure(errorMessage(error)));
  }

  /** Wait, without a lock, until the session NAME can be regrouped, and then regroup it. */
  async runWhenIdle(name: string): Promise<Result> {
    const { now, sleep } = this.#context.ports;
    const deadline = now() + IDLE_WAIT_MS;
    for (;;) {
      const last = now() >= deadline;
      const session = this.#context.observe(name);
      const ready =
        session && (session.state === "live" || isStranded(session))
          ? // eslint-disable-next-line no-await-in-loop
            (await this.#obstacle(session)) === null
          : session?.state !== "blocked";
      if (last || ready) {
        // eslint-disable-next-line no-await-in-loop
        const result = await this.locked(() => this.run(name, false), LOCK_WAIT_SECONDS);
        if (last || result.action !== "skipped") {
          return result;
        }
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(IDLE_POLL_MS);
    }
  }

  /** Name the result, and record it for status unless nothing was to do. */
  #finish(name: string, regrouped: Outcome): Result {
    const { crewList, ports, stateDir } = this.#context;
    const { conversation, harness } = sessionEntry(crewList, name);
    const { action, reason } = regrouped;
    const at = new Date(ports.now()).toISOString();
    if (action !== "unchanged" || readLastRegroup(stateDir, conversation)) {
      recordRegroup(stateDir, conversation, { at, action, ...(reason ? { reason } : {}) });
    }
    return { name, harness, ...regrouped };
  }
}

function regroupProblems(results: Result[]): Problem[] {
  return results.flatMap(({ action, name, reason, startupMessage }) => [
    ...(action === "skipped" || action === "failed"
      ? [problem(`regroup-${action}`, String(reason), name)]
      : []),
    ...unsentProblems(name, startupMessage),
  ]);
}

/** Run a parsed `regroup` and return its exit code. */
export async function runRegroup(ports: Ports, request: Request): Promise<number> {
  const context = requestContext(ports, request);
  const names = selectedSessions(context.crewList, request);
  const regroup = new Regroup(context);
  const results = request.whenIdle
    ? await Promise.all(
        names.map((name) =>
          regroup.runWhenIdle(name).catch((error: unknown) => regroup.fail(name, error)),
        ),
      )
    : await regroup.locked(() => pooled(names, (name) => regroup.run(name, true)));
  const problems = regroupProblems(results);
  const scheduled = results.some(({ action }) => action === "scheduled");
  printReport(ports, request, "cause", {
    schema: 5,
    sessions: results,
    ...(scheduled ? { detachedOutput: detachedOutput(context.crewList.root) } : {}),
    problems,
    warnings: [],
  });
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
