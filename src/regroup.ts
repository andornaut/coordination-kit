// `workspace-kit regroup`: put live sessions under their group in the native app, without a restart.
import { resolve } from "node:path";

import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  errorMessage,
  pendingQuestionRoles,
  readRoleList,
  resolveAddresses,
  roleEntry,
  workspaceLayout,
} from "./coordination-cli.ts";
import { namePrompt } from "./frontend-stop.ts";
import { type Problem, problem } from "./problems.ts";
import {
  type GroupingContext,
  groupingFor,
  groupingPorts,
  isStranded,
  readLastRegroup,
  recordRegroup,
  scheduleRegroup,
} from "./session-grouping.ts";
import { observeRegisteredSessions, processes } from "./session-observation.ts";
import { instructMoved, resumeLock, unsentProblem } from "./sessions.ts";
import type {
  Group,
  Harness,
  Orientation,
  Ports,
  ProcessInfo,
  Regrouped,
  Request,
  Session,
  WorkspaceSettings,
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
  role: string;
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
  readonly #ports: Ports;
  readonly #root: string;
  readonly #settings: WorkspaceSettings;
  readonly #context: GroupingContext;
  readonly roles: string[];

  constructor(ports: Ports, request: Request) {
    this.#ports = ports;
    this.#root = workspaceRoot(ports.env ?? process.env, request);
    this.#settings = readWorkspaceSettings(this.#root, ports.readFile);
    const roleList = readRoleList(ports, this.#root);
    this.roles = request.all
      ? Object.keys(roleList.roles)
      : resolveAddresses(roleList, request.addresses);
    this.#context = {
      ports: groupingPorts(ports),
      settings: this.#settings,
      roleList,
      stateDir: workspaceLayout(roleList).stateDir,
      observe: (role) =>
        observeRegisteredSessions(roleList, this.#settings, ports).find(
          (session) => session.role === role,
        ),
      current: () => {
        const current = readRoleList(ports, this.#root);
        return current.revision === roleList.revision ? current : null;
      },
    };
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
    const pending = (this.#ports.pendingRoles ?? pendingQuestionRoles)(this.#ports, this.#root);
    return pending.has(session.role) ? "The role has a pending question" : null;
  }

  async #regroup(role: string, schedule: boolean): Promise<Outcome> {
    const session = this.#context.observe(role);
    if (!session || ["dead", "missing", "unbound"].includes(session.state ?? "")) {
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
      scheduleRegroup(this.#context.ports.tmux, this.#root, role);
      const reason = "This session runs the command, so it is regrouped once it is idle";
      return { action: "scheduled", reason, group };
    }
    const obstacle = await this.#obstacle(session);
    if (obstacle) {
      return skipped(obstacle, group);
    }
    if (this.#context.current() === null) {
      return skipped("The registry changed; retry regroup", group);
    }
    const applied = await groupingFor(session.harness).apply(this.#context, session);
    if (!stranded || this.#context.observe(role)?.state !== "live") {
      return applied;
    }
    // An interrupted start did not send them.
    const { ports, roleList } = this.#context;
    return {
      reason: "The session was outside its checkout and moved there",
      ...applied,
      orientation: await instructMoved({ ...this.#ports, sleep: ports.sleep }, roleList, role),
    };
  }

  /** Regroup ROLE. SCHEDULE is whether the caller's own session is handed to a detached process. */
  async run(role: string, schedule: boolean): Promise<Result> {
    try {
      return this.#finish(role, await this.#regroup(role, schedule));
    } catch (error) {
      return this.fail(role, error);
    }
  }

  fail(role: string, error: unknown): Result {
    return this.#finish(role, failure(errorMessage(error)));
  }

  /** Wait, without a lock, until ROLE can be regrouped, and then regroup it. */
  async runWhenIdle(role: string): Promise<Result> {
    const { now, sleep } = this.#context.ports;
    const deadline = now() + IDLE_WAIT_MS;
    for (;;) {
      const last = now() >= deadline;
      const session = this.#context.observe(role);
      const ready =
        session && (session.state === "live" || isStranded(session))
          ? // eslint-disable-next-line no-await-in-loop
            (await this.#obstacle(session)) === null
          : session?.state !== "blocked";
      if (last || ready) {
        // eslint-disable-next-line no-await-in-loop
        const result = await this.locked(LOCK_WAIT_SECONDS, () => this.run(role, false));
        if (last || result.action !== "skipped") {
          return result;
        }
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(IDLE_POLL_MS);
    }
  }

  /** Name the result, and record it for status unless nothing was to do. */
  #finish(role: string, regrouped: Outcome): Result {
    const { ports, roleList, stateDir } = this.#context;
    const { conversations, harness } = roleEntry(roleList, role);
    const { action, reason } = regrouped;
    const id = conversations[harness];
    if (id !== null) {
      const at = new Date(ports.now()).toISOString();
      if (action !== "unchanged" || readLastRegroup(stateDir, id)) {
        recordRegroup(stateDir, id, { at, action, ...(reason ? { reason } : {}) });
      }
    }
    return { role, harness, ...regrouped };
  }

  #own(session: Session): boolean {
    const socket = this.#context.roleList.codexControlSocket;
    const all = (this.#ports.processes ?? (() => processes("/proc", socket)))();
    const env = this.#ports.env ?? process.env;
    return (
      runsUnder(all, this.#ports.pid ?? process.pid, session) ||
      // The app server, not the frontend, runs the commands of a Codex session.
      (session.harness === "codex" && session.id !== null && env.CODEX_THREAD_ID === session.id)
    );
  }
}

function regroupProblems(results: Result[]): Problem[] {
  return results.flatMap(({ action, orientation, reason, role }) => [
    ...(action === "skipped" || action === "failed"
      ? [problem(`regroup-${action}`, `${role}: ${String(reason)}`, role)]
      : []),
    ...(["not-sent", "unavailable"].includes(orientation?.state ?? "")
      ? [unsentProblem(role, orientation)]
      : []),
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
        regroup.roles.map((role) =>
          regroup.runWhenIdle(role).catch((error: unknown) => regroup.fail(role, error)),
        ),
      )
    : await regroup.locked(0, () => pooled(regroup.roles, (role) => regroup.run(role, true)));
  const problems = regroupProblems(results);
  (ports.output ?? console.log)(
    JSON.stringify({ schema: 2, sessions: results, problems, warnings: [] }, null, 2),
  );
  return problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
