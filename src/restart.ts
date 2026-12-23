// `workspace-kit restart`: stop sessions as `stop` does, and then start the same ones.
import { EXIT_OK, EXIT_PROBLEMS } from "./command-line.ts";
import { printLifecycle } from "./lifecycle-report.ts";
import { startSessions } from "./start.ts";
import { stopSessions } from "./stop.ts";
import type { Ports, Request } from "./types.ts";

/** Run a parsed `restart` and return its exit code. */
export async function runRestart(ports: Ports, request: Request): Promise<number> {
  const stopped = await stopSessions(ports, request);
  if (stopped.scheduled) {
    printLifecycle(ports, request, stopped);
    return EXIT_OK;
  }
  const { sessions } = stopped;
  // A start without a session or a crew would take the whole workspace.
  if (!request.all && !sessions.length) {
    printLifecycle(ports, request, stopped);
    return EXIT_OK;
  }
  const started = await startSessions(ports, {
    command: "start",
    help: false,
    all: false,
    send: false,
    now: false,
    whenIdle: false,
    count: 1,
    apps: [],
    trust: [],
    root: request.root,
    format: request.format,
    names: request.all ? [] : sessions.map(({ name }) => name),
    crews: request.all ? [] : [...new Set(sessions.map(({ crew }) => crew))],
  });
  const report = {
    ...started,
    // A session that did not stop still runs, so the start kept it.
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
    problems: [...stopped.problems, ...started.problems],
  };
  printLifecycle(ports, request, report);
  return report.problems.length ? EXIT_PROBLEMS : EXIT_OK;
}
