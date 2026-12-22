// A held Claude handoff target that an interrupted `start --handoff` left outside its checkout.
import { existsSync } from "node:fs";

import type { PanePorts } from "./claude-pane.ts";
import { errorMessage, readRoleList, roleEntry, workspaceLayout } from "./coordination-cli.ts";
import { namePrompt } from "./frontend-stop.ts";
import { frontendFile } from "./private-file.ts";
import { type Problem, problem } from "./problems.ts";
import { type GroupingContext, groupingFor, isStranded } from "./session-grouping.ts";
import { inspectPanes, observeRegisteredSessions, processes } from "./session-observation.ts";
import { marker, sessionName } from "./session-plan.ts";
import type { Group, Handoff, Ports, RoleList, Session, WorkspaceSettings } from "./types.ts";

/** How long the prompt hook, which looks every second, may take to collect its prompt. */
const PROMPT_TIMEOUT_MS = 10000;

type HandoffPrompt = "collected" | "not-collected" | "none";

/** What `start --handoff` reports for a target that it found outside its checkout. */
export interface HeldResult {
  role: string;
  harness: "claude";
  state: "live" | "blocked";
  action: "moved" | "preserved";
  pane?: string;
  launchCwd?: string;
  conversation: string | null;
  registered: boolean;
  reason?: string;
  problemCode?: "checkout-not-reached";
  group?: Group;
  /** Whether the launch hook collected the handoff prompt, or `none` when no prompt waited. */
  handoffPrompt?: HandoffPrompt;
}

interface HeldTarget {
  session: Session;
  observe: () => Session | undefined;
}

/**
 * The conversation of the frontend that Workspace Kit launched as ROLE's target of HANDOFF. Its
 * session has not joined the handoff yet, so only the pane's exact markers name it.
 */
function launchedConversation(
  ports: Ports & PanePorts,
  roleList: RoleList,
  settings: WorkspaceSettings,
  handoff: Handoff,
  role: string,
): string | null {
  const all = (ports.processes ?? (() => processes("/proc", roleList.codexControlSocket)))();
  const name = sessionName(roleEntry(roleList, role));
  const [pane, ...others] = (ports.panes ?? inspectPanes)(all).filter(
    (found) => found.session === `claude-${settings.tmuxSessionSuffix}` && found.name === name,
  );
  const revision = /^sessions-r(\d+)-/.exec(pane?.marker ?? "")?.[1];
  if (
    !pane?.id ||
    others.length ||
    pane.role !== role ||
    pane.harness !== "claude" ||
    revision === undefined ||
    pane.marker !== marker(Number(revision), role, "claude", pane.id) ||
    pane.frontends.length !== 1 ||
    pane.frontends[0]!.id !== pane.id
  ) {
    return null;
  }
  const option = ports.tmux(["show-options", "-pqv", "-t", pane.pane, "@session-handoff-marker"]);
  return option.trim() === handoff.id ? pane.id : null;
}

/** ROLE's held target when it runs outside its checkout, where an interrupted start left it. */
export function strandedTarget(
  ports: Ports & PanePorts,
  roleList: RoleList,
  settings: WorkspaceSettings,
  handoff: Handoff,
  role: string,
): HeldTarget | null {
  try {
    const launched = launchedConversation(ports, roleList, settings, handoff, role);
    const fresh =
      launched !== null && launched !== roleEntry(roleList, role).conversations.claude
        ? { [role]: launched }
        : {};
    const observe = () =>
      observeRegisteredSessions(roleList, settings, ports, undefined, {
        harness: "claude",
        fresh,
      }).find((session) => session.role === role);
    const session = observe();
    return session && isStranded(session) ? { session, observe } : null;
  } catch {
    // The launch makes the same observations and reports the failure.
    return null;
  }
}

/** Whether ROLE is bound and placed as ROLE-LIST says. Other targets can join meanwhile. */
function unchanged(ports: Ports, roleList: RoleList, role: string): boolean {
  const facts = (list: RoleList) => {
    const { claudeLaunchCwd, conversations, cwd } = roleEntry(list, role);
    return JSON.stringify([claudeLaunchCwd, conversations.claude, cwd]);
  };
  return facts(readRoleList(ports, roleList.root)) === facts(roleList);
}

/**
 * Verify or correct the group of a stranded target and move it to its checkout once, where the hook
 * of its launch delivers the handoff prompt. The hook removes the prompt file when it does.
 */
export async function finishTarget(
  ports: GroupingContext["ports"] & Ports,
  roleList: RoleList,
  settings: WorkspaceSettings,
  handoff: Handoff,
  { observe, session }: HeldTarget,
): Promise<HeldResult> {
  const { role } = session;
  const { stateDir } = workspaceLayout(roleList);
  const finish = `workspace-kit start --handoff ${handoff.id} ${role}`;
  const result = {
    role,
    harness: "claude" as const,
    ...(session.pane ? { pane: session.pane } : {}),
    ...(session.launchCwd ? { launchCwd: session.launchCwd } : {}),
    conversation: session.id,
    registered: session.registered !== false,
  };
  const blocked = (reason: string, group?: Group): HeldResult => ({
    ...result,
    state: "blocked",
    action: "preserved",
    problemCode: "checkout-not-reached",
    reason,
    ...(group ? { group } : {}),
  });
  const where = `${namePrompt(ports.tmux, session).reason}`;
  try {
    const context: GroupingContext = {
      ports,
      settings,
      roleList,
      stateDir,
      observe,
      current: () => (unchanged(ports, roleList, role) ? roleList : null),
      finish,
    };
    const grouping = groupingFor("claude");
    const obstacle =
      (await grouping.obstacle(context, session)) ??
      (context.current() === null ? "The registry changed" : null);
    if (obstacle) {
      return blocked(`${where}. ${obstacle}. Once that is resolved, run ${finish}`);
    }
    const prompt = frontendFile(stateDir, String(session.id), "prompt.txt");
    const waiting = existsSync(prompt);
    const applied = await grouping.apply(context, session);
    if (observe()?.state !== "live") {
      return blocked(applied.reason ?? where, applied.group);
    }
    for (
      const deadline = ports.now() + PROMPT_TIMEOUT_MS;
      existsSync(prompt) && ports.now() < deadline;
    ) {
      // eslint-disable-next-line no-await-in-loop
      await ports.sleep(500);
    }
    return {
      ...result,
      state: "live",
      action: "moved",
      ...(applied.reason ? { reason: applied.reason } : {}),
      group: applied.group,
      handoffPrompt: existsSync(prompt) ? "not-collected" : waiting ? "collected" : "none",
    };
  } catch (error) {
    return blocked(`${where}. ${errorMessage(error)}`);
  }
}

/** A problem for each moved target whose handoff prompt still waits. */
export function undeliveredProblems(
  handoff: Handoff | null,
  results: {
    role: string;
    handoffPrompt?: HandoffPrompt | undefined;
    registered?: boolean;
  }[],
): Problem[] {
  return results
    .filter(({ handoffPrompt }) => handoff && handoffPrompt === "not-collected")
    .map(({ registered, role }) =>
      problem(
        "handoff-prompt-not-delivered",
        `${role}: the target is in its checkout, but its handoff prompt was not delivered: the ` +
          "launch hook did not collect it, because its wait expired or hooks are restricted. Exit " +
          `the session and run workspace-kit start --handoff ${handoff!.id} ${role}${
            registered === false ? " --new" : ""
          }`,
        role,
      ),
    );
}
