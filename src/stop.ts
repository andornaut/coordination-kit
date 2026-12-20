import { resolve } from "node:path";

import { EXIT_OK, EXIT_PROBLEMS, helpText, parseCommand, workspaceRoot } from "./command-line.ts";
import {
  pendingQuestionRoles,
  readRoleList,
  resolveAddresses,
  workspaceLayout,
} from "./coordination-cli.ts";
import { stopCommandTimeout, stopManagedRunner, workspaceDk } from "./delivery-runner.ts";
import { stopFrontend } from "./frontend-stop.ts";
import { observeRegisteredSessions } from "./session-observation.ts";
import { resumeLock } from "./sessions.ts";
import { blockedProblems, formatReport } from "./start.ts";
import type { Ports, Request, Session } from "./types.ts";
import { withWorkspaceLifecycle, workspaceWakeControl } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

export async function main(
  ports: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const request = parseCommand(["stop", ...argv]);
  if (request.help) {
    (ports.output ?? console.log)(helpText("stop"));
    return EXIT_OK;
  }
  return runStop(ports, request);
}

/** Run a parsed `stop` and return its exit code. */
export async function runStop(ports: Ports, request: Request): Promise<number> {
  const output = ports.output ?? console.log;
  const root = workspaceRoot(ports.env ?? process.env, request);
  const settings = readWorkspaceSettings(root, ports.readFile);
  const { deliveryManaged } = settings;
  const wake = workspaceWakeControl(root, ports);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  // stop ADDRESS exits only the selected sessions and leaves wakes and the runner alone.
  const scoped = request.addresses.length > 0;
  const selected = new Set(
    scoped ? resolveAddresses(roleList, request.addresses) : Object.keys(roleList.roles),
  );
  const runnerPorts = {
    dk: ports.dk ?? workspaceDk(root, stopCommandTimeout),
    env: ports.env ?? process.env,
  };
  const currentRoleList = () => {
    const current = readRoleList(ports, root);
    if (current.revision !== roleList.revision) {
      throw new Error("Registry changed; re-plan before retrying stop");
    }
    return current;
  };

  return withWorkspaceLifecycle(layout, () =>
    resumeLock(resolve(layout.stateDir, "session-resume.lock"), async () => {
      currentRoleList();
      if (!scoped) {
        await wake.set!(true);
        currentRoleList();
      }
      const runner = !scoped && deliveryManaged ? stopManagedRunner(runnerPorts, root) : null;
      const observe = (previousSession?: Session) => {
        const sessions = observeRegisteredSessions(
          currentRoleList(),
          settings,
          ports,
          previousSession,
        );
        currentRoleList();
        return sessions;
      };
      const sessions = observe().filter((session) => selected.has(session.role));
      const pending = sessions.some((session) => session.state === "live")
        ? (ports.pendingRoles ?? pendingQuestionRoles)(ports, root)
        : new Set<string>();
      const report = [];
      for (const session of sessions) {
        report.push(
          // eslint-disable-next-line no-await-in-loop
          await stopFrontend(
            session,
            (previous) => observe(previous).find((current) => current.role === session.role),
            ports,
            pending,
          ),
        );
      }
      const problems = blockedProblems(report, runner);
      output(formatReport(report, runner, scoped ? null : { paused: true }, problems));
      return problems.length ? EXIT_PROBLEMS : EXIT_OK;
    }),
  );
}
