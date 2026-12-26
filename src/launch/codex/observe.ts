// `session observe`: act on a changed title of a Codex pane, which can show that a reset replaced
// its conversation.
import type { SessionEntry, SessionList } from "../coordination.ts";
import { owedInstructions, oweInstructions } from "../instructions/owedInstructions.ts";
import { startupInstructions } from "../instructions/startupInstructions.ts";
import { sendStartupMessage } from "../instructions/startupMessage.ts";
import { runTmux } from "../panes/tmux.ts";
import { workOf } from "../sessionList.ts";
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
}

function observe(ports: Ports, settings: WorkspaceSettings, paneId: string): Observation | null {
  const sessionList = ports.coordination.sessionList();
  const all = readProcesses(ports, sessionList);
  const panes = (ports.panes ?? inspectPanes)(all);
  const pane = panes.find((candidate) => candidate.pane === paneId);
  const entry = pane?.name ? sessionList.sessions[pane.name] : undefined;
  if (
    !pane ||
    entry?.harness !== "codex" ||
    pane.tmuxSession !== `codex-${settings.tmuxSessionSuffix}`
  ) {
    return null;
  }
  const lineage = conversationsOf(entry);
  const own = (conversation: string | null | undefined): boolean =>
    typeof conversation === "string" && lineage.has(conversation);
  if (!own(pane.conversation) || !managedPane(pane, entry.name, "codex", lineage)) {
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
  return { sessionList, entry, pane, pid: frontend?.pid, valid };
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

/** Send the conversation that a reset started its startup instructions; see sendStartupMessage. */
async function sendInstructions(
  ports: Ports,
  settings: WorkspaceSettings,
  { entry, sessionList }: Observation,
): Promise<StartupMessage> {
  const work = workOf(await ports.coordination.sessionCheck([entry.address]), entry.name);
  const instructions = startupInstructions({ sessionList, ports, settings }, entry, work);
  return sendStartupMessage(ports, sessionList, entry, instructions, "clear");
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
  const nativeCwd = verified.entry.codexNativeCwd;
  const verifyBinding = async () => {
    const latest = look();
    if (
      !samePane(original, latest, id) ||
      latest.entry.codexNativeCwd !== nativeCwd ||
      !(await verifiedCurrent(ports, latest))
    ) {
      throw new Error("Exact live Codex binding changed during grouping");
    }
  };
  let group;
  let startupMessage;
  try {
    const status = await (ports.codexThreadGrouping ?? codexThreadGrouping)(
      verified.sessionList.codexControlSocket,
      { threadId: id, cwd: verified.entry.cwd, nativeCwd, root },
      verifyBinding,
    );
    group = codexGroup(status, nativeCwd);
  } finally {
    // Last, because the turn that the message starts defers the grouping.
    if (owedInstructions(stateDir, id)) {
      startupMessage = await sendInstructions(ports, settings, verified);
    }
  }
  return { group, startupMessage };
}

/** The session of a pane, or why nothing was done with it. */
export interface PaneReport {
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
}

/** Reconcile the pane of the request, which a launch made, after its title changed. */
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
          return unverified();
        }
        const { address, conversation, name, title } = original.entry;
        let id = conversation;
        if (!codexTitleMatches(original.pane.title, id)) {
          hide();
          const candidate = await rebindToTitle(ports, stateDir, original);
          if (!candidate) {
            return finish("unverified");
          }
          id = candidate;
        }
        const current = id === conversation ? original : look();
        if (!samePane(original, current, id) || !(await verifiedCurrent(ports, current))) {
          return unverified();
        }
        const nameStatus = await (ports.codexThreadName ?? codexThreadName)(
          current.sessionList.codexControlSocket,
          id,
          title,
          true,
        );
        const repaired = repairMarkers(tmux, selectedSettings, current, id);
        const changed = repaired || nameStatus === "set";
        const verified = changed ? look() : current;
        if (
          !samePane(original, verified, id) ||
          verified.pane.conversation !== id ||
          (changed && !(await verifiedCurrent(ports, verified)))
        ) {
          return unverified();
        }
        setCodexThreadShort(tmux, paneId, id);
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
