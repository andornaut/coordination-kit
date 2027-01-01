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
import { deliveryKitProblem } from "./delivery/installedKits.ts";
import { namePrompt } from "./panes/prompt.ts";
import { tmuxWithin } from "./panes/tmux.ts";
import { askPiRoam, pluginFindings } from "./pi/roam.ts";
import { type Problem, problem, type ProblemCode } from "./problems.ts";
import { attachLine } from "./report.ts";
import { selectedSessions } from "./sessionList.ts";
import { unconnectedProblems } from "./sessions/connection.ts";
import { requestContext, type SessionContext } from "./sessions/context.ts";
import { inspectGroup, readLastRegroup, unverifiedGroupProblems } from "./sessions/grouping.ts";
import { sessionProblems } from "./sessions/launch.ts";
import { inspectPanes, observeSessions, readProcesses } from "./sessions/observation.ts";
import { OUTSIDE_PANE, reportedSession } from "./sessions/plan.ts";
import { lifecycleBusy } from "./sessions/workspaceLifecycle.ts";
import type { Pane, Ports, ProcessInfo, Request, Session, SystemPorts } from "./types.ts";
import { nameLostFolder } from "./vibe/start.ts";

const STATUS_MS = 5000;

/** The problems that a session has for a moment while a command starts, stops or regroups it. */
const PASSING: ReadonlySet<string> = new Set<ProblemCode>([
  "group-unverified",
  "session-blocked",
  "session-not-connected",
  "settings-not-applied",
  "working-directory-not-reached",
]);

/** A session as its pane, processes or server show it. */
interface ObservedSession extends Omit<Session, "state"> {
  state: "live" | "stopped" | "blocked" | "unknown";
}

export interface Observation {
  /** A command that changes sessions is at work, so the problems that it causes are left out. */
  changing: boolean;
  sessions: ObservedSession[];
  /** Null when delivery is not configured. */
  runner: DeliveryRunner | null;
  /** What Delivery Kit says about each project, or null when it supplied no report. */
  deliveries: ProjectDelivery[] | null;
  /** The names of the sessions whose server no longer has their conversation. */
  lost: string[];
  /** How to open each tmux session that has a session which waits for the user. */
  open: string[];
  problems: Problem[];
  warnings: Problem[];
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
      const session =
        failure === undefined ? nameLostFolder(ports, namePrompt(ports.tmux, found)) : found;
      const regroup = readLastRegroup(stateDir, session.conversation);
      return {
        ...session,
        ...(await inspectGroup(context, session)),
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
  const busyBefore = await lifecycleBusy(context);
  // Delivery Kit runs as a child process, so it starts before the reads that block this one.
  const asked = deliverySources(root, sessionList, settings).length
    ? observeDelivery(ports, root, STATUS_MS)
    : null;
  const { failure, sessions } = await inspectSessions(
    context,
    selectedSessions(sessionList, request),
  );
  // The command can also begin or end while the sessions are read.
  const changing = busyBefore || (await lifecycleBusy(context));
  const passes = ({ problemCode, state }: Session): boolean =>
    changing && state === "blocked" && PASSING.has(problemCode ?? "session-blocked");
  const delivery = (await asked) ?? { runner: null, projects: [], partial: false };
  const unfit = deliveryKitProblem(root);
  const unanswered = delivery.runner?.running === null;
  const waiting = sessions.filter(
    (session) =>
      session.pane && (session.waitsForAnswer || (session.state === "blocked" && !passes(session))),
  );
  const roam = sessions.filter(({ harness }) => harness === "pi-roam");
  // A session that could not be observed has the cause. A stopped one has none.
  const plugin =
    roam.length > 0 && roam.every(({ problemCode }) => problemCode !== "pi-roam-unavailable")
      ? pluginFindings(context.ports, settings)
      : { problems: [], warnings: [] };
  const unconnected = await unconnectedProblems(ports, sessions);
  return {
    changing,
    sessions: sessions.map((session) => {
      const { reason, ...observed } = observedSession(session, failure);
      return reason === undefined || passes(session) ? observed : { ...observed, reason };
    }),
    runner: delivery.runner,
    deliveries: unanswered && delivery.partial !== true ? null : delivery.projects,
    lost: sessions
      .filter(({ problemCode }) => problemCode === "conversation-missing")
      .map(({ name }) => name),
    open: [...new Set(waiting.flatMap(({ tmuxSession }) => tmuxSession ?? []))].map(attachLine),
    problems: [
      ...(failure === undefined ? [] : [problem("tmux-unavailable", failure, "tmux")]),
      // The reason of an unknown runner says that none is installed.
      ...(unfit === null || unfit.code === "kit-missing" ? [] : [unfit]),
      ...[
        ...sessions
          .filter(({ reason }) => reason !== OUTSIDE_PANE)
          .flatMap((session) => sessionProblems(context, session)),
        ...unverifiedGroupProblems(sessions),
        ...unconnected,
      ].filter(({ code }) => !changing || !PASSING.has(code)),
      ...(sessions.some(({ harness }) => harness === "claude")
        ? remoteOriginProblems(settings, root)
        : []),
      ...plugin.problems,
      ...(unanswered
        ? [problem("delivery-unavailable", String(delivery.runner?.reason), "delivery-kit")]
        : []),
    ],
    warnings: plugin.warnings,
  };
}
