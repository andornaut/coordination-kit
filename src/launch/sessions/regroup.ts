// `session regroup`: put live sessions under their group in the Claude or Codex app, without a
// restart.
import { type SessionIdentity, sessionLabel } from "../../core/address.ts";
import { errorMessage } from "../../core/errors.ts";
import type { Harness } from "../../registry/schema.ts";
import { namePrompt } from "../panes/prompt.ts";
import { type Problem, problem } from "../problems.ts";
import { type Report, reported } from "../report.ts";
import { selectedSessions, sessionEntry, workOf } from "../sessionList.ts";
import type { Group, Ports, Regrouped, Request, Session, StartupMessage } from "../types.ts";
import { requestContext, type SessionContext } from "./context.ts";
import {
  callersOf,
  detachedOutput,
  groupingFor,
  isStranded,
  readLastRegroup,
  recordRegroup,
  runDetachedFor,
} from "./grouping.ts";
import { actWhenIdle, busyReason, dialogReason } from "./idle.ts";
import { instructMoved, NOT_RUNNING, unsentProblems } from "./launch.ts";
import { observeSessions } from "./observation.ts";
import { isStopped } from "./plan.ts";

/** How many sessions are regrouped at once. Each poll reads the whole process table. */
const CONCURRENCY = 4;

interface Outcome extends Regrouped {
  /** The startup instructions of a session that was outside its working directory. */
  startupMessage?: StartupMessage;
}

interface Result extends Outcome, SessionIdentity {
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

const skipped = (reason: string, group: Group): Regrouped => ({ action: "skipped", reason, group });

/** Name the result, and record it for status unless nothing was to do. */
function finish(context: SessionContext, name: string, regrouped: Outcome): Result {
  const { ports, sessionList, stateDir } = context;
  const { address, conversation, harness } = sessionEntry(sessionList, name);
  const { action, reason } = regrouped;
  const at = new Date(ports.now()).toISOString();
  if (action !== "unchanged" || readLastRegroup(stateDir, conversation)) {
    recordRegroup(stateDir, conversation, { at, action, ...(reason ? { reason } : {}) });
  }
  return { name, address, harness, ...regrouped };
}

/** The group of SESSION, which is live or stranded, when it has to be corrected, else its result. */
async function toCorrect(
  context: SessionContext,
  session: Session,
): Promise<{ group: Group } | { done: Regrouped }> {
  const { group } = await groupingFor(session.harness).inspect(context, session);
  return group.state !== "unverified" && !isStranded(session)
    ? { done: { action: "unchanged", ...(group.reason ? { reason: group.reason } : {}), group } }
    : { group };
}

/** Why SESSION has to be waited for, or null. One with nothing to correct is not. */
async function waitReason(context: SessionContext, session: Session): Promise<string | null> {
  if (isStopped(session)) {
    return null;
  }
  if (session.state !== "live" && !isStranded(session)) {
    return dialogReason(context, session);
  }
  // Codex moves only a conversation that its app server has loaded. A move ends no background job.
  const reason = await busyReason(context, session, { jobs: false, loaded: true });
  return reason !== null && "done" in (await toCorrect(context, session)) ? null : reason;
}

/** Regroup the session NAME, which is idle. With OWN, a detached process does it instead. */
async function regroupSession(
  context: SessionContext,
  name: string,
  own: boolean,
): Promise<Outcome> {
  const { ports } = context;
  const session = context.observe(name);
  if (!session || isStopped(session)) {
    const reason = NOT_RUNNING;
    return { action: "unchanged", reason, group: { state: "none", directory: null, reason } };
  }
  const stranded = isStranded(session);
  if (session.state !== "live" && !stranded) {
    const reason = namePrompt(ports.tmux, session).reason ?? "The session could not be verified";
    return skipped(reason, { state: "unverified", directory: null, reason });
  }
  const found = await toCorrect(context, session);
  if ("done" in found) {
    return found.done;
  }
  const { group } = found;
  if (own) {
    runDetachedFor(context, "regroup", name);
    const reason = "This session runs the command, so it is regrouped once it is idle";
    return { action: "scheduled", reason, group };
  }
  if (context.current(name) === null) {
    return skipped("The session's record changed; retry regroup", group);
  }
  const applied = await groupingFor(session.harness).apply(context, session);
  if (!stranded || context.observe(name)?.state !== "live") {
    return applied;
  }
  // An interrupted start did not send them.
  const check = await ports.coordination.sessionCheck([session.address]);
  return {
    reason: "The session was outside its working directory and moved there",
    ...applied,
    startupMessage: await instructMoved(context, name, workOf(check, name), "move"),
  };
}

/** As regroupSession, for a result that is recorded. A failure is one too. */
async function regroup(context: SessionContext, name: string, own = false): Promise<Result> {
  try {
    return finish(context, name, await regroupSession(context, name, own));
  } catch (error) {
    return finish(context, name, failure(errorMessage(error)));
  }
}

function regroupProblems(results: Result[]): Problem[] {
  return results.flatMap(({ action, address, harness, reason, startupMessage }) => [
    ...(action === "skipped" || action === "failed"
      ? [problem(`regroup-${action}`, String(reason), sessionLabel({ address, harness }))]
      : []),
    ...unsentProblems({ address, harness }, startupMessage),
  ]);
}

/** Regroup the sessions that REQUEST selects, each once it is idle. */
export async function runRegroup(ports: Ports, request: Request): Promise<Report> {
  const context = requestContext(ports, request);
  const { sessionList, settings } = context;
  const names = selectedSessions(sessionList, request);
  const own = callersOf(context, observeSessions(sessionList, settings, context.ports, names));
  const others = names.filter((name) => !own.includes(name));
  const results = await actWhenIdle<Result>(ports, settings, others, {
    look: waitReason,
    act: async (current, idle) =>
      new Map(
        (await pooled(idle, (name) => regroup(current, name))).map((done) => [done.name, done]),
      ),
    leave: (name, reason) =>
      finish(context, name, skipped(reason, { state: "unverified", directory: null, reason })),
  });
  // Last, because a session is idle only once the command that it runs has ended.
  for (const name of own) {
    // eslint-disable-next-line no-await-in-loop
    results.push(await regroup(context, name, true));
  }
  const nameIndexes = new Map<string, number>();
  for (const [index, name] of names.entries()) {
    if (!nameIndexes.has(name)) {
      nameIndexes.set(name, index);
    }
  }
  results.sort((a, b) => (nameIndexes.get(a.name) ?? -1) - (nameIndexes.get(b.name) ?? -1));
  const problems = regroupProblems(results);
  const scheduled = results.some(({ action }) => action === "scheduled");
  return reported(6, {
    sessions: results,
    ...(scheduled ? { detachedOutput: detachedOutput(sessionList.root) } : {}),
    problems,
    warnings: [],
  });
}
