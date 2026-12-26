// `session restart`: stop sessions as `stop` does, and then start the same ones.
import { errorMessage } from "../../core/errors.ts";
import { assertNotifyAddresses } from "../delivery/deliveryRunner.ts";
import type { Report } from "../report.ts";
import type { Ports, StopRequest, WorkspaceSettings } from "../types.ts";
import { kitCommand } from "../workspace.ts";
import { requestContext } from "./context.ts";
import { type LifecycleReport, lifecycleReport } from "./lifecycleReport.ts";
import { startSessions } from "./start.ts";
import { runOrSchedule, stopSessions } from "./stop.ts";

/** Stop the sessions that REQUEST selects, and start the same ones. */
export async function runRestart(ports: Ports, request: StopRequest): Promise<Report> {
  const context = requestContext(ports, request);
  const { sessionList, settings } = context;
  // The start refuses these too, but only once the sessions have ended.
  assertNotifyAddresses(sessionList, settings.deliveryNotify);
  return lifecycleReport(
    await runOrSchedule(context, "restart", request, () =>
      restartSessions(ports, settings, request),
    ),
  );
}

/** As runRestart, under the lifecycle lock of the caller. */
async function restartSessions(
  ports: Ports,
  settings: WorkspaceSettings,
  request: StopRequest,
): Promise<LifecycleReport> {
  const { root } = request;
  const stopped = await stopSessions(ports, settings, request);
  const { sessions } = stopped;
  // A start without a selection would take the whole workspace.
  if (!request.all && !sessions.length) {
    return stopped;
  }
  const names = request.all ? [] : sessions.map(({ name }) => name);
  const starting = startSessions(
    ports,
    settings,
    { addresses: [], names, root, trust: [] },
    "restart",
  );
  const started = await starting.catch((error: unknown) => {
    const start = ["session start", ...names.map((name) => `--session ${name}`)].join(" ");
    throw new Error(
      `The sessions were stopped, but the start failed: ${errorMessage(error)}. ` +
        `Run ${kitCommand(root, ports, start)}`,
      { cause: error },
    );
  });
  const running = new Set(
    sessions.filter(({ state }) => state === "blocked").map(({ name }) => name),
  );
  return {
    ...started,
    // A session that did not stop keeps the state and reason of the stop.
    sessions: started.sessions.map((session) => {
      const { draftLost, endedBy, interrupted, reason, state } =
        sessions.find(({ name }) => name === session.name) ?? {};
      return state === "blocked"
        ? { ...session, state, reason }
        : {
            ...session,
            ...(endedBy ? { endedBy } : {}),
            ...(interrupted ? { interrupted } : {}),
            ...(draftLost ? { draftLost } : {}),
          };
    }),
    problems: [
      ...stopped.problems,
      ...started.problems.filter(
        ({ code, subject }) => code !== "session-blocked" || !running.has(String(subject)),
      ),
    ],
  };
}
