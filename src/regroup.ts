// `workspace-kit regroup`: put live sessions under their group in the native app, without a restart.
import { resolve } from "node:path";

import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  crewCheck,
  errorMessage,
  pendingQuestionSessions,
  readCrewList,
  selectedSessions,
  sessionEntry,
} from "./coordination-cli.ts";
import { namePrompt } from "./pane-prompt.ts";
import { type Problem, problem } from "./problems.ts";
import {
  type GroupingContext,
  groupingContext,
  groupingFor,
  isStranded,
  readLastRegroup,
  recordRegroup,
  scheduleRegroup,
} from "./session-grouping.ts";
import { processes } from "./session-observation.ts";
import { instructMoved, isUnsent, resumeLock, unsentProblem, workOf } from "./sessions.ts";
import type {
  Group,
  Harness,
  Orientation,
  Ports,
  ProcessInfo,
  Regrouped,
  Request,
  Session,
} from "./types.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

/** How long a scheduled regroup waits for its session to be idle. */
const IDLE_WAIT_MS = 600000;
const IDLE_POLL_MS = 5000;
/** How many sessions are regrouped at once. Each poll reads the whole process table. */
const CONCURRENCY = 4;
/** How long a scheduled regroup waits for another Workspace Kit command. */
const LOCK_WAIT_SECONDS = 60;

interface Outcome extends Regrouped {
  /** The startup instructions of a session that was outside its checkout. */
  orientation?: Orientation;
}

interface Result extends Outcome {
  name: string;
  harness: Harness;
}

/** Whether PID runs under the frontend of SESSION. */
function runsUnder(all: ProcessInfo[], pid: number, session: Session): boolean {
  const parents = new Map(all.map((entry) => [entry.pid, entry.ppid]));
  const seen = new Set<number>();
  for (
    let current: number | undefined = pid;
    current !== undefined && !seen.has(current);
    current = parents.get(current)
  ) {
    if (current === session.frontendPid) {
      return true;
    }
    seen.add(current);
  }
  return false;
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
  readonly #context: GroupingContext;
  readonly names: string[];

  constructor(ports: Ports, request: Request) {
    const root = workspaceRoot(ports.env ?? process.env, request);
    const settings = readWorkspaceSettings(root, ports.readFile);
    const crewList = readCrewList(ports, root);
    this.names = selectedSessions(crewList, request);
    this.#context = groupingContext(ports, settings, crewList);
  }

  /** Hold both locks that start and stop hold, so that no two commands type in one pane. */
  locked<T>(waitSeconds: number, action: () => Promise<T>): Promise<T> {
    const { stateDir } = this.#context;
    return resumeLock(
      resolve(stateDir, "workspace-lifecycle.lock"),
      () => resumeLock(resolve(stateDir, "session-resume.lock"), action, waitSeconds),
      waitSeconds,
    );
  }

  /** Why the live SESSION cannot be regrouped now, or null. */
  async #obstacle(session: Session): Promise<string | null> {
    const obstacle = await groupingFor(session.harness).obstacle(this.#context, session);
    if (obstacle) {
      return obstacle;
    }
    const { crewList, ports } = this.#context;
    const pending = (ports.pendingSessions ?? pendingQuestionSessions)(ports, crewList.root);
    return pending.has(session.name) ? "The session has a pending question" : null;
  }

  async #regroup(name: string, schedule: boolean): Promise<Outcome> {
    const session = this.#context.observe(name);
    if (!session || ["dead", "missing"].includes(session.state ?? "")) {
      const reason = "The session is not running";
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
    if (schedule && this.#own(session)) {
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
      reason: "The session was outside its checkout and moved there",
      ...applied,
      orientation: await instructMoved(this.#context, name, workOf(check, name)),
    };
  }

  /** Regroup the session NAME. SCHEDULE is whether the caller's own session is handed to a detached process. */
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
        const result = await this.locked(LOCK_WAIT_SECONDS, () => this.run(name, false));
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

  #own(session: Session): boolean {
    const { crewList, ports } = this.#context;
    const all = (ports.processes ?? (() => processes("/proc", crewList.codexControlSocket)))();
    const env = ports.env ?? process.env;
    return (
      runsUnder(all, ports.pid ?? process.pid, session) ||
      // The app server, not the frontend, runs the commands of a Codex session.
      (session.harness === "codex" && env.CODEX_THREAD_ID === session.conversation)
    );
  }
}

function regroupProblems(results: Result[]): Problem[] {
  return results.flatMap(({ action, name, orientation, reason }) => [
    ...(action === "skipped" || action === "failed"
      ? [problem(`regroup-${action}`, `${name}: ${String(reason)}`, name)]
      : []),
    ...(isUnsent(orientation) ? [unsentProblem(name, orientation)] : []),
  ]);
}

export async function main(
  ports: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const request = parseCommand(["regroup", ...argv]);
  if (request.help) {
    (ports.output ?? console.log)(helpText("regroup"));
    return EXIT_OK;
  }
  return runRegroup(ports, request);
}

/** Run a parsed `regroup` and return its exit code. */
export async function runRegroup(ports: Ports, request: Request): Promise<number> {
  const regroup = new Regroup(ports, request);
  const results = request.whenIdle
    ? await Promise.all(
        regroup.names.map((name) =>
          regroup.runWhenIdle(name).catch((error: unknown) => regroup.fail(name, error)),
        ),
      )
    : await regroup.locked(0, () => pooled(regroup.names, (name) => regroup.run(name, true)));
  const problems = regroupProblems(results);
  (ports.output ?? console.log)(
    JSON.stringify({ schema: 3, sessions: results, problems, warnings: [] }, null, 2),
  );
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
