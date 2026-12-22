import { codexThreadGrouping } from "./codex-grouping.ts";
import { ownedCodexPaneHook, setCodexThreadShort } from "./codex-pane.ts";
import { codexThreadName } from "./codex-thread-name.ts";
import { codexTitleMatches, unnamedCodexTitle } from "./codex-title.ts";
import { EXIT_OK, EXIT_PROBLEMS, workspaceRoot } from "./command-line.ts";
import { ckJson, crewCheck, isObject, readCrewList, workspaceLayout } from "./coordination-cli.ts";
import { owedInstructions, oweInstructions } from "./owed-instructions.ts";
import { startupInstructions } from "./session-instructions.ts";
import { inspectPanes, readProcesses, runTmux } from "./session-observation.ts";
import { conversationsOf, managedPane, marker } from "./session-plan.ts";
import { markPane } from "./sessions.ts";
import { sendStartupMessage } from "./startup-message.ts";
import type {
  CrewList,
  Orientation,
  Pane,
  Ports,
  Request,
  SessionEntry,
  WorkspaceSettings,
} from "./types.ts";
import { withWorkspaceLifecycle } from "./workspace-lifecycle.ts";
import { readWorkspaceSettings } from "./workspace-settings.ts";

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
    frontend.mode === settings.codex.mode;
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

/** Send the conversation that a reset started its startup instructions; see queueOrientation. */
function sendInstructions(
  ports: Ports,
  root: string,
  { crewList, entry }: Observation,
): Orientation {
  const work = crewCheck(ports, root, [entry.crew]).sessions.find(
    ({ name }) => name === entry.name,
  );
  if (!work) {
    throw new Error("Coordination Kit did not report the reset session");
  }
  const instructions = startupInstructions(crewList, entry, work);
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

/** Reconcile one exact WK-owned pane, triggered by its native title change. */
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
    output(JSON.stringify({ schema: 2, pane: paneId, state, ...details }));
    return code;
  };
  try {
    settings = (ports.readWorkspaceSettings ?? readWorkspaceSettings)(root);
    const selectedSettings = settings;
    const { stateDir } = workspaceLayout({ root });
    return await withWorkspaceLifecycle(
      { stateDir },
      async () => {
        const original = observe(ports, root, selectedSettings, paneId);
        if (!original) {
          hide();
          return finish("unmanaged", EXIT_OK);
        }
        managed = true;
        if (!original.valid) {
          hide();
          return finish("unverified", EXIT_PROBLEMS);
        }
        const { conversation, crew, name } = original.entry;
        let id = conversation;
        if (!codexTitleMatches(original.pane.title, id)) {
          hide();
          const candidate = unnamedCodexTitle(original.pane.title);
          // Another session of the crew can show its conversation in the same directory.
          if (
            !candidate ||
            Object.values(original.crewList.sessions).some((entry) =>
              conversationsOf(entry).has(candidate),
            )
          ) {
            return finish("unverified", EXIT_PROBLEMS);
          }
          // Before the registry changes, after which nothing else shows the reset.
          oweInstructions(stateDir, candidate, { items: [], lost: [] });
          const receipt = ckJson(ports, root, [
            "session",
            "rebind",
            name,
            "--from",
            id,
            "--to",
            candidate,
          ]);
          if (
            !isObject(receipt) ||
            receipt.schema !== 1 ||
            receipt.harness !== "codex" ||
            receipt.session !== name ||
            receipt.crew !== crew ||
            receipt.conversation !== candidate ||
            typeof receipt.bound !== "boolean" ||
            receipt.duplicate === receipt.bound ||
            typeof receipt.duplicate !== "boolean" ||
            !isObject(receipt.registry) ||
            !Number.isSafeInteger(receipt.registry.revision) ||
            (receipt.bound &&
              (!isObject(receipt.replaced) ||
                receipt.replaced.from !== id ||
                receipt.replaced.revision !== receipt.registry.revision))
          ) {
            throw new Error("Coordination Kit did not confirm the exact Codex rebind");
          }
          id = candidate;
        }
        const current =
          id === conversation ? original : observe(ports, root, selectedSettings, paneId);
        if (!samePane(original, current, id) || !verifiedCurrent(ports, root, current)) {
          hide();
          return finish("unverified", EXIT_PROBLEMS);
        }
        const nameStatus = await (ports.codexThreadName ?? codexThreadName)(
          current.crewList.codexControlSocket!,
          id,
          name,
          true,
        );
        const own = marker(name, "codex", id);
        const repaired = current.pane.marker !== own || current.pane.conversation !== id;
        if (repaired) {
          markPane(
            {
              ...current.entry,
              mode: selectedSettings.codex.mode,
              tmuxSession: current.pane.tmuxSession,
              pane: paneId,
              marker: own,
            },
            tmux,
          );
        }
        const changed = repaired || nameStatus === "set";
        const verified = changed ? observe(ports, root, selectedSettings, paneId) : current;
        if (
          !samePane(original, verified, id) ||
          verified.pane.conversation !== id ||
          (changed && !verifiedCurrent(ports, root, verified))
        ) {
          hide();
          return finish("unverified", EXIT_PROBLEMS);
        }
        setCodexThreadShort(tmux, paneId, id);
        const nativeCwd = verified.entry.codexNativeCwd;
        const verifyBinding = () => {
          const latest = observe(ports, root, selectedSettings, paneId);
          if (
            !samePane(original, latest, id) ||
            latest.entry.codexNativeCwd !== nativeCwd ||
            !verifiedCurrent(ports, root, latest)
          ) {
            throw new Error("Exact live Codex binding changed during grouping");
          }
        };
        let groupingStatus;
        let orientation;
        try {
          groupingStatus = await (ports.codexThreadGrouping ?? codexThreadGrouping)(
            verified.crewList.codexControlSocket!,
            { threadId: id, cwd: verified.entry.cwd, nativeCwd },
            verifyBinding,
          );
        } finally {
          // Last, because the turn that the message starts defers the grouping.
          if (owedInstructions(stateDir, id)) {
            orientation = sendInstructions(ports, root, verified);
          }
        }
        return finish(id === conversation ? "verified" : "rebound", EXIT_OK, {
          session: name,
          crew,
          conversation: id,
          groupingStatus,
          ...(orientation ? { orientation } : {}),
        });
      },
      LOCK_WAIT_SECONDS,
    );
  } catch (error) {
    try {
      hide();
    } catch {
      /* A missing pane has no tail to clear. Preserve the original failure. */
    }
    throw error;
  }
}
