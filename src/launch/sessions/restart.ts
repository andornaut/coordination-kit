// `workspace-kit restart`: stop sessions as `stop` does, and then start the same ones.
import { assertNotifyAddresses } from "../delivery/deliveryRunner.ts";
import { type LifecycleReport, printLifecycle } from "./lifecycleReport.ts";
import { requestContext } from "./context.ts";
import { quote } from "../panes/shellQuote.ts";
import { startSessions } from "./start.ts";
import { runOrSchedule, stopSessions } from "./stop.ts";
import type { Ports, Request, WorkspaceSettings } from "../types.ts";
import { errorMessage } from "../values.ts";

/** Run a parsed `restart` and return its exit code. */
export async function runRestart(ports: Ports, request: Request): Promise<number> {
  const context = requestContext(ports, request);
  const { crewList, settings } = context;
  // The start refuses these too, but only once the sessions have ended.
  assertNotifyAddresses(crewList, settings.deliveryNotify);
  const report = await runOrSchedule(context, request, () =>
    restartSessions(ports, crewList.root, settings, request),
  );
  return printLifecycle(ports, request, report);
}

/** Stop the selected sessions and start the same ones, under the caller's lifecycle lock. */
async function restartSessions(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  request: Request,
): Promise<LifecycleReport> {
  const stopped = await stopSessions(ports, root, settings, request);
  const { sessions } = stopped;
  // A start without a selection would take the whole workspace.
  if (!request.all && !sessions.length) {
    return stopped;
  }
  const names = request.all ? [] : sessions.map(({ name }) => name);
  const starting = startSessions(
    ports,
    root,
    settings,
    { addresses: [], lead: false, names, trust: [] },
    "restart",
  );
  const started = await starting.catch((error: unknown) => {
    const command = [
      "workspace-kit start",
      ...names.map((name) => `--session ${name}`),
      ...(request.root === undefined ? [] : [`--root ${quote(request.root)}`]),
    ].join(" ");
    throw new Error(
      `The sessions were stopped, but the start failed: ${errorMessage(error)}. Run ${command}`,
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
