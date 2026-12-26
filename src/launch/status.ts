// What the panes, processes and servers of the machine show of the sessions and the delivery
// runner, for `status`. Each source has STATUS_MS to answer. What it cannot tell is unknown.
import { errorMessage } from "../core/errors.ts";
import { remoteOriginProblems } from "./claude/launch.ts";
import { readCodexThreadGroup } from "./codex/grouping.ts";
import { codexProxy } from "./codex/threadName.ts";
import {
  type DeliveryRunner,
  deliverySources,
  observeDelivery,
  type ProjectDelivery,
} from "./delivery/deliveryRunner.ts";
import { namePrompt } from "./panes/prompt.ts";
import { tmuxWithin } from "./panes/tmux.ts";
import { askPiRoam } from "./pi/roam.ts";
import { type Problem, problem } from "./problems.ts";
import { attachLine } from "./report.ts";
import { selectedSessions } from "./sessionList.ts";
import { requestContext, type SessionContext } from "./sessions/context.ts";
import { inspectGroup, readLastRegroup, unverifiedGroupProblems } from "./sessions/grouping.ts";
import { sessionProblems } from "./sessions/launch.ts";
import { inspectPanes, observeSessions, readProcesses } from "./sessions/observation.ts";
import { OUTSIDE_PANE, reportedSession } from "./sessions/plan.ts";
import type { Pane, Ports, ProcessInfo, Request, Session, SystemPorts } from "./types.ts";

const STATUS_MS = 5000;

/** A session as its pane, processes or server show it. */
export interface ObservedSession extends Omit<Session, "state"> {
  state: "live" | "stopped" | "blocked" | "unknown";
}

export interface Observation {
  sessions: ObservedSession[];
  runner: DeliveryRunner;
  /** What Delivery Kit says about each project, or null when it did not answer. */
  deliveries: ProjectDelivery[] | null;
  /** How to open each tmux session that has a session which waits for the user. */
  open: string[];
  problems: Problem[];
}

/** PORTS with a time limit on what they ask. */
const boundedPorts = (ports: Ports): Ports => ({
  ...ports,
  tmux: ports.tmux ?? tmuxWithin(STATUS_MS),
  piRoam: ports.piRoam ?? ((server, request) => askPiRoam(server, request, STATUS_MS)),
  codexThreadGroup:
    ports.codexThreadGroup ??
    ((socket, target) => readCodexThreadGroup(codexProxy, STATUS_MS, socket, target)),
});

/**
 * The sessions NAMES with their groups and last regroups, and why tmux or the processes were
 * unreadable.
 */
async function inspectSessions(
  context: SessionContext,
  names: string[],
): Promise<{ sessions: Session[]; failure: string | undefined }> {
  const { ports, sessionList, settings, stateDir } = context;
  let failure: string | undefined;
  const read = <T>(source: () => T[]): T[] => {
    try {
      return failure === undefined ? source() : [];
    } catch (error) {
      failure = errorMessage(error);
      return [];
    }
  };
  const readers: SystemPorts = {
    ...ports,
    processes: () => read(() => readProcesses(ports, sessionList)),
    panes: (all: ProcessInfo[]): Pane[] =>
      read(() => (ports.panes ? ports.panes(all) : inspectPanes(all, ports.tmux))),
  };
  const observed = observeSessions(sessionList, settings, readers, names);
  const sessions = await Promise.all(
    observed.map(async (found): Promise<Session> => {
      const session = failure === undefined ? namePrompt(ports.tmux, found) : found;
      const regroup = readLastRegroup(stateDir, session.conversation);
      return {
        ...session,
        group: await inspectGroup(context, session),
        ...(regroup ? { regroup } : {}),
      };
    }),
  );
  return { sessions, failure };
}

/** SESSION as `status` reports it. FAILURE is why its pane is unknown. */
function observedSession(session: Session, failure: string | undefined): ObservedSession {
  const { group, ...reported } = reportedSession(session) as ObservedSession;
  if (failure !== undefined && session.harness !== "pi-roam") {
    return { ...reported, state: "unknown", reason: failure };
  }
  if (session.problemCode === "pi-roam-unavailable") {
    return { ...reported, state: "unknown" };
  }
  // Its process proves that it runs, in a terminal of the user.
  if (session.reason === OUTSIDE_PANE) {
    return { ...reported, state: "live" };
  }
  return { ...reported, ...(group && reported.state === "live" ? { group } : {}) };
}

/**
 * Observe the sessions that REQUEST selects, and the Delivery Kit runner when delivery is
 * configured.
 */
export async function observeStatus(ports: Ports, request: Request): Promise<Observation> {
  const context = requestContext(boundedPorts(ports), request);
  const { sessionList, settings } = context;
  const { root } = sessionList;
  // Delivery Kit runs as a child process, so it starts before the reads that block this one.
  const asked = deliverySources(root, sessionList, settings).length
    ? observeDelivery(ports, root, STATUS_MS)
    : null;
  const { failure, sessions } = await inspectSessions(
    context,
    selectedSessions(sessionList, request),
  );
  const delivery = (await asked) ?? { runner: { status: "not configured" as const }, projects: [] };
  const unanswered = delivery.runner.status === "unavailable";
  const waiting = sessions.filter(
    ({ pane, state, waitsForAnswer }) => pane && (waitsForAnswer || state === "blocked"),
  );
  return {
    sessions: sessions.map((session) => observedSession(session, failure)),
    runner: delivery.runner,
    deliveries: unanswered ? null : delivery.projects,
    open: [...new Set(waiting.flatMap(({ tmuxSession }) => tmuxSession ?? []))].map(attachLine),
    problems: [
      ...(failure === undefined ? [] : [problem("tmux-unavailable", failure, "tmux")]),
      ...sessions
        .filter(({ reason }) => reason !== OUTSIDE_PANE)
        .flatMap((session) => sessionProblems(context, session)),
      ...unverifiedGroupProblems(sessions),
      ...remoteOriginProblems(
        settings,
        root,
        sessions
          .filter(({ harness }) => harness === "claude")
          .map(({ cwd, launchCwd }) => launchCwd ?? cwd),
      ),
      ...(unanswered
        ? [problem("delivery-unavailable", String(delivery.runner.reason), "delivery-kit")]
        : []),
    ],
  };
}
