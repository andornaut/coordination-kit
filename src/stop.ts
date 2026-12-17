import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { helpText, parseCommand } from "./command-line.ts";
import { pendingQuestionRoles, readRoleList, workspaceLayout } from "./coordination-cli.ts";
import { stopCommandTimeout, stopManagedRunner, workspaceDk } from "./delivery-runner.ts";
import { assertOrdinaryWorkspace } from "./retired-admission.ts";
import { observeRegisteredSessions, runTmux } from "./session-observation.ts";
import { resumeLock } from "./sessions.ts";
import { classifyPane, formatReport } from "./start.ts";
import type { Ports, Session, SessionSettings, Tmux } from "./types.ts";
import { withWorkspaceLifecycle, workspaceWakeControl } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

function hasVisiblePrompt(tmux: Tmux, session: Session, channel: string | undefined): boolean {
  try {
    return (
      classifyPane(tmux(["capture-pane", "-p", "-t", String(session.pane)]), channel) !== "none"
    );
  } catch {
    return false;
  }
}

interface StopResult {
  role: string;
  harness: string;
  state: string;
  action?: string;
  reason?: string | undefined;
}

async function stopFrontend(
  session: Session,
  observe: (previous: Session) => Session | undefined,
  ports: Ports,
  settings: SessionSettings,
  pending: Set<string>,
): Promise<StopResult> {
  const { harness, id, pane, reason, role, state } = session;
  const label = { role, harness };
  if (state === "missing" || state === "dead") {
    return { ...label, state: "stopped", action: "already-stopped" };
  }
  if (state === "unbound") {
    return { ...label, state, action: "none" };
  }
  if (state !== "live") {
    return { ...label, state: "blocked", reason };
  }

  const blocked = (problem: string) => ({
    ...label,
    state: "blocked",
    reason: `Pane ${pane}, conversation ${id}. ${problem}`,
  });
  const tmux = ports.tmux ?? runTmux;
  const sleep = ports.sleep ?? delay;
  if (pending.has(session.role) || hasVisiblePrompt(tmux, session, settings.claudeChannel)) {
    return blocked("A known pending prompt needs to be handled in its client");
  }
  for (let press = 0; press < 2; press++) {
    const current = observe(session);
    if (current?.state === "dead" || current?.state === "missing") {
      return {
        ...label,
        state: "stopped",
        ...(press === 0 ? { action: "already-stopped" } : {}),
      };
    }
    if (current?.state !== "live" || current.pane !== pane || current.id !== id) {
      return blocked("Frontend identity changed before exit");
    }

    try {
      // Use the client quit shortcut. Never type text or confirm a client prompt.
      tmux([
        "if-shell",
        "-F",
        "-t",
        String(pane),
        `#{&&:#{==:#{pane_current_command},${harness}},#{==:#{pane_in_mode},0}}`,
        `send-keys -t ${pane} C-d`,
      ]);
    } catch {
      return blocked("Could not request graceful exit");
    }
    if (press === 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(100);
    }
  }
  for (let attempt = 0; attempt < 10; attempt++) {
    const actual = observe(session);
    if (actual?.state === "dead" || actual?.state === "missing") {
      return { ...label, state: "stopped" };
    }
    if (attempt < 9) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(250);
    }
  }
  return blocked("Graceful exit did not complete. Check the client and retry");
}

export async function main(
  ports: Ports = {},
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const request = parseCommand(["stop", ...argv]);
  const output = ports.output ?? console.log;
  if (request.help) {
    output(helpText("stop"));
    return 0;
  }
  const root = realpathSync(request.root ?? process.cwd());
  assertOrdinaryWorkspace(root);
  const wake = workspaceWakeControl(root, ports);
  const roleList = readRoleList(ports, root);
  const layout = workspaceLayout(roleList);
  const { deliveryStartup, sessions: settings } = readWorkspaceSettings(root, ports.readFile);
  const runnerPorts = {
    dk: ports.dk ?? workspaceDk(root, stopCommandTimeout),
    env: ports.env ?? process.env,
  };
  const currentRoleList = () => {
    assertOrdinaryWorkspace(root);
    const current = readRoleList(ports, root);
    if (current.revision !== roleList.revision) {
      throw new Error("Registry changed; re-plan before retrying stop");
    }
    return current;
  };

  return withWorkspaceLifecycle(layout, () =>
    resumeLock(resolve(layout.stateDir, "session-resume.lock"), async () => {
      currentRoleList();
      await wake.set!(layout, true);
      currentRoleList();
      const runner =
        deliveryStartup === "coordinator" ? stopManagedRunner(runnerPorts, root) : null;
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
      const sessions = observe();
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
            settings,
            pending,
          ),
        );
      }
      output(formatReport(report, runner, { paused: true }));
      return report.some((item) => item.state === "blocked") || runner?.action === "blocked"
        ? 1
        : 0;
    }),
  );
}
