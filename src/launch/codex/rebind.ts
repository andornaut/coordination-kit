import { codexThreadGrouping } from "./grouping.ts";
import { ownedCodexPaneHook, setCodexThreadShort } from "./pane.ts";
import { codexThreadName } from "./threadName.ts";
import { codexTitleMatches, unnamedCodexTitle } from "./title.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "../commandLine.ts";
import { ckJson, crewCheck, readCrewList, workspaceLayout } from "../coordinationCli.ts";
import { owedInstructions, oweInstructions } from "../instructions/owedInstructions.ts";
import { codexGroup } from "../sessions/grouping.ts";
import { markPane } from "../sessions/launch.ts";
import { inspectPanes, readProcesses } from "../sessions/observation.ts";
import { conversationsOf, managedPane, marker } from "../sessions/plan.ts";
import { startupInstructions } from "../instructions/startupInstructions.ts";
import { sendStartupMessage } from "../instructions/startupMessage.ts";
import { runTmux } from "../panes/tmux.ts";
import type {
  CrewList,
  Pane,
  Ports,
  Request,
  SessionEntry,
  StartupMessage,
  Tmux,
  WorkspaceSettings,
} from "../types.ts";
import { isObject } from "../values.ts";
import { withWorkspaceLifecycle } from "../sessions/workspaceLifecycle.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";

/** How long a title event waits for another Workspace Kit command. */
const LOCK_WAIT_SECONDS = 30;

interface Observation {
  crewList: CrewList;
  entry: SessionEntry;
  pane: Pane;
  pid: number | undefined;
  valid: boolean;
}

function observe(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  paneId: string,
): Observation | null {
  const crewList = readCrewList(ports, root);
  const socket = crewList.codexControlSocket;
  const all = readProcesses(ports, crewList);
  const panes = (ports.panes ?? inspectPanes)(all);
  const pane = panes.find((candidate) => candidate.pane === paneId);
  const entry = pane?.name ? crewList.sessions[pane.name] : undefined;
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
    Boolean(socket) &&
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
  return { crewList, entry, pane, pid: frontend?.pid, valid };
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
function sendInstructions(
  ports: Ports,
  root: string,
  settings: WorkspaceSettings,
  { crewList, entry }: Observation,
): StartupMessage {
  const work = crewCheck(ports, root, [entry.crew]).sessions.find(
    ({ name }) => name === entry.name,
  );
  if (!work) {
    throw new Error("Coordination Kit did not report the reset session");
  }
  const instructions = startupInstructions({ crewList, settings }, entry, work);
  return sendStartupMessage(ports, crewList, entry, instructions, "clear");
}

function verifiedCurrent(ports: Ports, root: string, observed: Observation): boolean {
  const { conversation, crew, name } = observed.entry;
  return crewCheck(ports, root, [crew]).sessions.some(
    (session) =>
      session.name === name &&
      session.harness === "codex" &&
      session.conversation === conversation &&
      session.exists === true,
  );
}

/** Whether RECEIPT confirms that `session rebind` bound the session NAME of CREW from FROM to TO. */
function rebindConfirmed(
  receipt: unknown,
  { crew, name }: SessionEntry,
  from: string,
  to: string,
): boolean {
  return (
    isObject(receipt) &&
    receipt.schema === 1 &&
    receipt.harness === "codex" &&
    receipt.session === name &&
    receipt.crew === crew &&
    receipt.conversation === to &&
    typeof receipt.bound === "boolean" &&
    receipt.duplicate !== receipt.bound &&
    typeof receipt.duplicate === "boolean" &&
    isObject(receipt.registry) &&
    Number.isSafeInteger(receipt.registry.revision) &&
    (!receipt.bound ||
      (isObject(receipt.replaced) &&
        receipt.replaced.from === from &&
        receipt.replaced.revision === receipt.registry.revision))
  );
}

/**
 * Bind the session of ORIGINAL to the unnamed thread that its pane title shows. Returns the thread's
 * ID, or null when the title shows none that is free.
 */
function rebindToTitle(
  ports: Ports,
  root: string,
  stateDir: string,
  original: Observation,
): string | null {
  const { conversation, name } = original.entry;
  const candidate = unnamedCodexTitle(original.pane.title);
  // Another session of the crew can show its conversation in the same directory.
  if (
    !candidate ||
    Object.values(original.crewList.sessions).some((entry) => conversationsOf(entry).has(candidate))
  ) {
    return null;
  }
  // Before the registry changes, after which nothing else shows the reset.
  oweInstructions(stateDir, candidate, { items: [], lost: [] });
  const receipt = ckJson(ports, root, [
    "session",
    "rebind",
    name,
    "--from",
    conversation,
    "--to",
    candidate,
  ]);
  if (!rebindConfirmed(receipt, original.entry, conversation, candidate)) {
    throw new Error("Coordination Kit did not confirm the exact Codex rebind");
  }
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
  const verifyBinding = () => {
    const latest = look();
    if (
      !samePane(original, latest, id) ||
      latest.entry.codexNativeCwd !== nativeCwd ||
      !verifiedCurrent(ports, root, latest)
    ) {
      throw new Error("Exact live Codex binding changed during grouping");
    }
  };
  let group;
  let startupMessage;
  try {
    const status = await (ports.codexThreadGrouping ?? codexThreadGrouping)(
      verified.crewList.codexControlSocket!,
      { threadId: id, cwd: verified.entry.cwd, nativeCwd, root },
      verifyBinding,
    );
    group = codexGroup(status, nativeCwd);
  } finally {
    // Last, because the turn that the message starts defers the grouping.
    if (owedInstructions(stateDir, id)) {
      startupMessage = sendInstructions(ports, root, settings, verified);
    }
  }
  return { group, startupMessage };
}

/** Reconcile the one pane of the request, which Workspace Kit launched, after its title changed. */
export async function runRebind(ports: Ports, request: Request): Promise<number> {
  const root = workspaceRoot(ports.env ?? process.env, request);
  const paneId = request.pane!;
  const tmux = ports.tmux ?? runTmux;
  const output = ports.output ?? console.log;
  let settings: WorkspaceSettings | undefined;
  let managed = false;
  const hide = () => {
    if (
      ownedCodexPaneHook(tmux, paneId, root) ||
      (managed && settings && observe(ports, root, settings, paneId))
    ) {
      setCodexThreadShort(tmux, paneId, null);
    }
  };
  const finish = (state: string, code: number, details = {}) => {
    output(JSON.stringify({ schema: 4, pane: paneId, state, ...details }));
    return code;
  };
  const unverified = () => {
    hide();
    return finish("unverified", EXIT_PROBLEMS);
  };
  try {
    settings = readWorkspaceSettings(root);
    const selectedSettings = settings;
    const look = () => observe(ports, root, selectedSettings, paneId);
    const { stateDir } = workspaceLayout({ root });
    return await withWorkspaceLifecycle(
      { stateDir },
      async () => {
        const original = look();
        if (!original) {
          hide();
          return finish("unmanaged", EXIT_OK);
        }
        managed = true;
        if (!original.valid) {
          return unverified();
        }
        const { conversation, crew, name } = original.entry;
        let id = conversation;
        if (!codexTitleMatches(original.pane.title, id)) {
          hide();
          const candidate = rebindToTitle(ports, root, stateDir, original);
          if (!candidate) {
            return finish("unverified", EXIT_PROBLEMS);
          }
          id = candidate;
        }
        const current = id === conversation ? original : look();
        if (!samePane(original, current, id) || !verifiedCurrent(ports, root, current)) {
          return unverified();
        }
        const nameStatus = await (ports.codexThreadName ?? codexThreadName)(
          current.crewList.codexControlSocket!,
          id,
          name,
          true,
        );
        const repaired = repairMarkers(tmux, selectedSettings, current, id);
        const changed = repaired || nameStatus === "set";
        const verified = changed ? look() : current;
        if (
          !samePane(original, verified, id) ||
          verified.pane.conversation !== id ||
          (changed && !verifiedCurrent(ports, root, verified))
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
        return finish(id === conversation ? "verified" : "rebound", EXIT_OK, {
          session: name,
          crew,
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
