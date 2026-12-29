// `session observe`: act on a changed title of a Codex pane, which can show that a reset replaced
// its conversation, and on the end of its process, after which the app server keeps the thread loaded.
import { recordAct } from "../../adapters/shared/kitAct.ts";
import { errorMessage } from "../../core/errors.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { configuredModel, sendClearedInstructions } from "../instructions/cleared.ts";
import { owedInstructions, oweInstructions } from "../instructions/owedInstructions.ts";
import { runTmux } from "../panes/tmux.ts";
import { codexSocket } from "../sessionList.ts";
import { codexGroup } from "../sessions/grouping.ts";
import { markPane } from "../sessions/launch.ts";
import { inspectPanes, readProcesses } from "../sessions/observation.ts";
import { conversationsOf, managedPane, marker } from "../sessions/plan.ts";
import { withWorkspaceLifecycle } from "../sessions/workspaceLifecycle.ts";
import type {
  Group,
  ObserveRequest,
  Pane,
  Ports,
  StartupMessage,
  Tmux,
  WorkspaceSettings,
} from "../types.ts";
import { laterCli, workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { codexThreadGrouping } from "./grouping.ts";
import { ownedCodexPaneHook, setCodexThreadShort } from "./pane.ts";
import { codexThreadModel } from "./thread.ts";
import { codexThreadName } from "./threadName.ts";
import { codexTitleMatches, unnamedCodexTitle } from "./title.ts";

/** How long a title event waits for another command. */
const LOCK_WAIT_SECONDS = 30;

interface Observation {
  sessionList: SessionList;
  entry: SessionEntry;
  pane: Pane;
  pid: number | undefined;
  valid: boolean;
  /** The pane is dead, and no other process runs the session. */
  ended: boolean;
}

function observe(ports: Ports, settings: WorkspaceSettings, paneId: string): Observation | null {
  const sessionList = ports.coordination.sessionList();
  const all = readProcesses(ports, sessionList);
  const panes = (ports.panes ?? inspectPanes)(all);
  const pane = panes.find((candidate) => candidate.pane === paneId);
  const entry = pane?.name ? sessionList.sessions[pane.name] : undefined;
  if (!pane || entry?.harness !== "codex") {
    return null;
  }
  const lineage = conversationsOf(entry);
  const own = (conversation: string | null | undefined): boolean =>
    typeof conversation === "string" && lineage.has(conversation);
  if (!managedPane(pane, entry.name, "codex", lineage)) {
    return null;
  }
  const [frontend] = pane.frontends;
  const owners = all.filter((item) => item.harness === "codex" && own(item.conversation));
  const valid =
    !pane.dead &&
    pane.frontends.length === 1 &&
    owners.length === 1 &&
    frontend?.harness === "codex" &&
    own(frontend.conversation) &&
    frontend.pid === owners[0]?.pid &&
    frontend.cwd === entry.cwd &&
    !frontend.unreadable &&
    frontend.remoteRequested === true &&
    frontend.threadTitleConfigured === true &&
    frontend.mode === settings.mode;
  return {
    sessionList,
    entry,
    pane,
    pid: frontend?.pid,
    valid,
    ended: pane.dead === true && !owners.length,
  };
}

function samePane(
  before: Observation,
  after: Observation | null,
  id: string,
): after is Observation {
  return (
    after !== null &&
    after.valid &&
    after.entry.conversation === id &&
    after.entry.name === before.entry.name &&
    after.pane.pane === before.pane.pane &&
    after.pid === before.pid &&
    codexTitleMatches(after.pane.title, id)
  );
}

/**
 * Give the thread ID, which a reset started, the configured model and effort, as a new conversation
 * gets them. Returns why that failed: the session keeps its role in any case.
 */
async function setConfiguredModel(
  ports: Ports,
  root: string,
  { pane, sessionList }: Observation,
  id: string,
): Promise<string | undefined> {
  const choice = configuredModel(root, "codex");
  if (Object.keys(choice).length === 0) {
    return undefined;
  }
  try {
    const socket = codexSocket(sessionList);
    await (ports.codexThreadModel ?? codexThreadModel)(socket, id, choice);
    return undefined;
  } catch (error) {
    const warning = `Codex did not take the configured model and effort: ${errorMessage(error)}`;
    try {
      // The hook that runs this command discards its output. tmux expands formats in the text.
      const text = `coordination-kit: ${warning}`.replaceAll("#", "##");
      (ports.tmux ?? runTmux)(["display-message", "-t", pane.pane, text]);
    } catch {
      /* No client shows the pane. */
    }
    return warning;
  }
}

async function verifiedCurrent({ coordination }: Ports, { entry }: Observation): Promise<boolean> {
  const { address, conversation, name } = entry;
  const { sessions } = await coordination.sessionCheck([address]);
  return sessions.some(
    (session) =>
      session.name === name &&
      session.harness === "codex" &&
      session.conversation === conversation &&
      session.exists === true,
  );
}

/**
 * Bind the session of ORIGINAL to the unnamed thread that its pane title shows. Returns the
 * thread's ID, or null when the title shows none that is free.
 */
async function rebindToTitle(
  { coordination }: Ports,
  stateDir: string,
  original: Observation,
): Promise<string | null> {
  const { conversation, name } = original.entry;
  const candidate = unnamedCodexTitle(original.pane.title);
  // Another session of the role can show its conversation in the same directory.
  if (
    !candidate ||
    Object.values(original.sessionList.sessions).some((entry) =>
      conversationsOf(entry).has(candidate),
    )
  ) {
    return null;
  }
  // Before the registry changes, after which nothing else shows the reset.
  oweInstructions(stateDir, candidate, { items: [], lost: [] });
  await coordination.rebindSession({ from: conversation, name, to: candidate });
  return candidate;
}

/** Set the markers of the observed pane to the conversation ID. Returns false when it has them. */
function repairMarkers(
  tmux: Tmux,
  settings: WorkspaceSettings,
  { entry, pane }: Observation,
  id: string,
): boolean {
  const own = marker(entry.name, "codex", id);
  if (pane.marker === own && pane.conversation === id) {
    return false;
  }
  markPane(
    {
      ...entry,
      mode: settings.mode,
      tmuxSession: pane.tmuxSession,
      pane: pane.pane,
      marker: own,
    },
    tmux,
  );
  return true;
}

/**
 * Put the thread ID of VERIFIED under its group, then send it the startup instructions that a reset
 * owes it. LOOK observes the pane again.
 */
async function groupThread(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  stateDir: string,
  look: () => Observation | null,
  original: Observation,
  verified: Observation,
  id: string,
) {
  const verifyBinding = async () => {
    const latest = look();
    if (!samePane(original, latest, id) || !(await verifiedCurrent(ports, latest))) {
      throw new Error("Exact live Codex binding changed during grouping");
    }
  };
  let group;
  let startupMessage;
  try {
    const status = await (ports.codexThreadGrouping ?? codexThreadGrouping)(
      codexSocket(verified.sessionList),
      { threadId: id, cwd: verified.entry.cwd, root },
      verifyBinding,
    );
    group = codexGroup(status, root);
  } finally {
    // Last, because the turn that the message starts defers the grouping.
    if (owedInstructions(stateDir, id)) {
      startupMessage = await sendClearedInstructions(
        ports,
        settings,
        verified.sessionList,
        verified.entry,
      );
    }
  }
  return { group, startupMessage };
}

async function repairThread(
  ports: Ports,
  tmux: Tmux,
  settings: WorkspaceSettings,
  look: () => Observation | null,
  original: Observation,
  id: string,
): Promise<Observation | null> {
  const current = id === original.entry.conversation ? original : look();
  if (!samePane(original, current, id) || !(await verifiedCurrent(ports, current))) {
    return null;
  }
  const nameStatus = await (ports.codexThreadName ?? codexThreadName)(
    codexSocket(current.sessionList),
    id,
    original.entry.title,
    true,
  );
  const repaired = repairMarkers(tmux, settings, current, id);
  const changed = repaired || nameStatus === "set";
  const verified = changed ? look() : current;
  if (
    !samePane(original, verified, id) ||
    verified.pane.conversation !== id ||
    (changed && !(await verifiedCurrent(ports, verified)))
  ) {
    return null;
  }
  return verified;
}

/** The session of a pane, or why nothing was done with it. */
interface PaneReport {
  readonly schema: 5;
  readonly pane: string;
  /**
   * `unmanaged` is a pane without a session of this root, and `rebound` one whose reset was
   * recorded.
   */
  readonly state: "rebound" | "unmanaged" | "unverified" | "verified";
  readonly session?: string;
  readonly address?: string;
  readonly conversation?: string;
  readonly group?: Group;
  readonly startupMessage?: StartupMessage;
  /** Why the new conversation did not get the configured model and effort. */
  readonly warning?: string;
}

/** Reconcile the pane of the request, which a launch made, after its title changed or its process ended. */
export async function runObserve(
  ports: Ports,
  { pane: paneId, root }: ObserveRequest,
): Promise<PaneReport> {
  const tmux = ports.tmux ?? runTmux;
  const hook = { cli: laterCli(root, ports), root };
  let settings: WorkspaceSettings | undefined;
  let managed = false;
  const hide = () => {
    if (
      ownedCodexPaneHook(tmux, paneId, hook) ||
      (managed && settings && observe(ports, settings, paneId))
    ) {
      setCodexThreadShort(tmux, paneId, null);
    }
  };
  const finish = (
    state: PaneReport["state"],
    details: Omit<PaneReport, "pane" | "schema" | "state"> = {},
  ): PaneReport => ({ schema: 5, pane: paneId, state, ...details });
  const unverified = () => {
    hide();
    return finish("unverified");
  };
  try {
    settings = readWorkspaceSettings(root);
    const selectedSettings = settings;
    const look = () => observe(ports, selectedSettings, paneId);
    const { stateDir } = workspaceLayout({ root });
    return await withWorkspaceLifecycle(
      { stateDir },
      async () => {
        const original = look();
        if (!original) {
          hide();
          return finish("unmanaged");
        }
        managed = true;
        if (!original.valid) {
          if (original.ended) {
            // Until the next start, its messages wait instead of starting a turn that no window shows.
            recordAct(stateDir, original.entry, "stopped");
          }
          return unverified();
        }
        const { address, conversation, name } = original.entry;
        let id = conversation;
        if (!codexTitleMatches(original.pane.title, id)) {
          hide();
          const candidate = await rebindToTitle(ports, stateDir, original);
          if (!candidate) {
            return finish("unverified");
          }
          id = candidate;
        }
        const verified = await repairThread(ports, tmux, selectedSettings, look, original, id);
        if (!verified) {
          return unverified();
        }
        setCodexThreadShort(tmux, paneId, id);
        // The record of the instructions shows a reset that is not finished, also after a failed run.
        const reset = conversationsOf(verified.entry).size > 1 && owedInstructions(stateDir, id);
        const warning = reset ? await setConfiguredModel(ports, root, verified, id) : undefined;
        const { group, startupMessage } = await groupThread(
          ports,
          root,
          selectedSettings,
          stateDir,
          look,
          original,
          verified,
          id,
        );
        return finish(id === conversation ? "verified" : "rebound", {
          session: name,
          address,
          conversation: id,
          group,
          ...(startupMessage ? { startupMessage } : {}),
          ...(warning === undefined ? {} : { warning }),
        });
      },
      LOCK_WAIT_SECONDS,
    );
  } catch (error) {
    try {
      hide();
    } catch {
      /* A missing pane has no short thread ID to clear. The first failure is the one to report. */
    }
    throw error;
  }
}
