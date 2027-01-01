// The sessions of Pi Roam: workers of a background server, without a terminal.
import { spawnSync } from "node:child_process";

import {
  OtherPlugin,
  otherRelease,
  roamAnswer,
  roamCommand,
  roamError,
  roamResult,
  roamSocket,
} from "../../adapters/pi/roam.ts";
import { withoutCaller } from "../../adapters/shared/caller.ts";
import { lastAct } from "../../adapters/shared/kitAct.ts";
import { sessionArgs, sessionLabel } from "../../core/address.ts";
import { launchSettings, type LaunchValues } from "../../core/configuration/launch.ts";
import { workspaceNameAt } from "../../core/configuration/layout.ts";
import { readUserConfig } from "../../core/configuration/userConfig.ts";
import { errorMessage } from "../../core/errors.ts";
import { isRecord } from "../../core/validate.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { processFailure } from "../delivery/kitProcess.ts";
import { type Problem, problem } from "../problems.ts";
import { sessionEntry } from "../sessionList.ts";
import { harnessMode, isStopped } from "../sessions/plan.ts";
import type { Env, Ports, RoamRequest, Session, SessionSettings, SystemPorts } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";

const START_MS = 60_000;
/** Allow time for the server to stop an active turn before archiving (STOP_MS in socket.ts). */
const REQUEST_MS = 30_000;
/** A move or rename of the workspace waits no longer than this. */
const MOVE_MS = 5_000;

const sockets = new Map<string, string>();

/**
 * Send REQUEST to the Pi Roam server NAME, and return its reply. The planning reads synchronously.
 * Each child process has MS to answer.
 */
export function askPiRoam(name: string, request: RoamRequest, ms = REQUEST_MS): unknown {
  const socket = sockets.get(name) ?? roamSocket(name, process.env, ms);
  sockets.set(name, socket);
  const { args, file, input } = roamCommand(socket, request);
  return roamAnswer(spawnSync(file, args, { encoding: "utf8", input, timeout: ms }));
}

/** Start the Pi Roam server NAME unless it runs. */
export function startPiRoam(name: string, env: Env): void {
  // Its output holds a sign-in link, so it is not read.
  const result = spawnSync("pi-roam", ["start", "--pi", name], {
    encoding: "utf8",
    // Its workers would pass the identity of the calling session on to their commands.
    env: withoutCaller(env),
    stdio: "ignore",
    timeout: START_MS,
  });
  if (result.status !== 0) {
    throw new Error(
      `Pi Roam server ${name} did not start: ${processFailure(result)}. Run pi-roam start --pi ${name}`,
    );
  }
}

/** The reply of the workspace's Pi Roam server to REQUEST, or an error that says what to do. */
export function piRoam(
  ports: SystemPorts,
  settings: Pick<SessionSettings, "pi-roam">,
  request: RoamRequest,
  ms?: number,
): Record<string, unknown> {
  const { server } = settings["pi-roam"];
  try {
    return roamResult(server, request.op, (ports.piRoam ?? askPiRoam)(server, request, ms));
  } catch (error) {
    throw roamError(server, error);
  }
}

/**
 * Let the joined SESSION work in FOLDER, that of its project, unless its own folder is in the
 * workspace: the server relays the wakes of the workspaces that its sessions' folders are in. Also
 * set the Session defaults of the workspace's project. LAUNCH is what the workspace sets. Gives
 * why either failed, or undefined.
 */
export function placePiRoam(
  ports: SystemPorts,
  launch: LaunchValues,
  {
    folder,
    session,
    sessionList,
  }: { folder: string; session: string; sessionList: () => SessionList },
): string | undefined {
  const warnings: string[] = [];
  let settings: Pick<SessionSettings, "pi-roam"> | undefined;
  try {
    settings = launchSettings(launch, readUserConfig()).harnesses;
    piRoam(ports, settings, { op: "move", session, folder });
  } catch (error) {
    warnings.push(
      `The session may get no wakes: ${errorMessage(error)}. ` +
        `A session belongs to one workspace: run session remove here if it has a role in another one, ` +
        `else set its location on the server's page to ${folder}`,
    );
  }
  try {
    if (settings) {
      const joined = { harness: "pi-roam", state: "live" };
      const unset = setRoamDefaults(ports, sessionList(), settings, [joined]);
      warnings.push(...unset.map(({ message }) => message));
    }
  } catch (error) {
    warnings.push(`Session defaults not set: ${errorMessage(error)}`);
  }
  return warnings.length ? warnings.join(". ") : undefined;
}

/**
 * What is wrong with the plugin of the server: a problem when it has another protocol, and a warning when it only is
 * of another release than this kit. A server that does not answer says nothing.
 */
export function pluginFindings(
  ports: SystemPorts,
  settings: Pick<SessionSettings, "pi-roam">,
): { problems: Problem[]; warnings: Problem[] } {
  const { server } = settings["pi-roam"];
  try {
    const reply = piRoam(ports, settings, { op: "list", sessions: [] }, MOVE_MS);
    const other = otherRelease(server, reply);
    return {
      problems: [],
      warnings: other === null ? [] : [problem("pi-roam-plugin-different", other, server)],
    };
  } catch (error) {
    return {
      problems:
        error instanceof OtherPlugin ? [problem("pi-roam-unavailable", error.message, server)] : [],
      warnings: [],
    };
  }
}

/**
 * The sessions ENTRIES of the workspace at ROOT as their server reports them. An archived one is stopped.
 * Without the server so is one that `session stop` ended, because only the server can bring it back.
 */
export function observePiRoam(
  ports: SystemPorts,
  settings: SessionSettings,
  root: string,
  entries: SessionEntry[],
): Session[] {
  const { server } = settings["pi-roam"];
  const sessions = entries.map(({ address, conversation, cwd, lead, name, title }) => ({
    name,
    title,
    address,
    lead,
    harness: "pi-roam" as const,
    conversation,
    cwd,
    mode: harnessMode(settings, "pi-roam"),
    server,
  }));
  let found: unknown;
  try {
    const ids = sessions.map(({ conversation }) => conversation);
    found = piRoam(ports, settings, { op: "list", sessions: ids }).sessions;
    if (!Array.isArray(found) || !found.every(isRecord)) {
      throw new Error("Unexpected reply of the Pi Roam server");
    }
  } catch (error) {
    const reason = errorMessage(error);
    const { stateDir } = workspaceLayout({ root });
    const isEnded = (session: Session) => lastAct(stateDir, session)?.act === "stopped";
    const first = sessions.find((session) => !isEnded(session));
    // They share the server, so one of them says what to do.
    const cause = (session: Session): string =>
      session === first ? reason : `The cause is that of ${sessionLabel(first!)}`;
    return sessions.map((session) =>
      isEnded(session)
        ? { ...session, state: "dead" }
        : {
            ...session,
            state: "blocked",
            problemCode: "pi-roam-unavailable",
            reason: `The session's state is unknown. ${cause(session)}`,
          },
    );
  }
  const rows = found as Record<string, unknown>[];
  return sessions.map((session): Session => {
    const row = rows.find((entry) => entry.session === session.conversation);
    switch (row?.state) {
      case "idle":
      case "working":
        return {
          ...session,
          state: "live",
          requestedMode: session.mode,
          busy: row.state === "working",
          ...(row.asks === true ? { waitsForAnswer: true } : {}),
          ...(row.name === session.title ? {} : { missingMarkers: true }),
        };
      case "archived":
        return { ...session, state: "dead" };
      case undefined:
      case "missing":
        return {
          ...session,
          state: "blocked",
          problemCode: "conversation-missing",
          reason:
            `Pi Roam server ${server} has no session ${session.conversation}. If the session is ` +
            "on another server, name that one in launch.harnesses.pi-roam.server. If it was deleted, run " +
            `session remove ${sessionArgs(session)}, then session start to create another session`,
        };
      default:
        return {
          ...session,
          state: "blocked",
          problemCode: "pi-roam-unavailable",
          reason:
            "The session's state is unknown. " +
            `Pi Roam reports a state that this version does not know: ${String(row?.state)}`,
        };
    }
  });
}

/** Archive the session CONVERSATION. The server refuses one that is archived already or is gone. */
export function archivePiRoam(
  ports: SystemPorts,
  settings: SessionSettings,
  conversation: string,
): void {
  const { sessions } = piRoam(ports, settings, { op: "list", sessions: [conversation] });
  const [row] = Array.isArray(sessions) ? (sessions as unknown[]) : [];
  if (!isRecord(row)) {
    throw new Error("Unexpected reply of the Pi Roam server");
  }
  if (row.state !== "archived" && row.state !== "missing") {
    piRoam(ports, settings, { op: "archive", session: conversation });
  }
}

/** Whether the Pi Roam server of ROOT says that the session NAME runs, null when it does not say. */
export function piRoamRuns(ports: Ports, root: string, name: string): boolean | null {
  const entry = sessionEntry(ports.coordination.sessionList(), name);
  const [session] = observePiRoam(ports, readWorkspaceSettings(root), root, [entry]);
  return session === undefined || session.state === "blocked" ? null : !isStopped(session);
}

/**
 * Restore the archived SESSION, or keep the live one, and give it its title. The server moves one whose
 * folder is outside the workspace, as after a rename of the workspace's folder, because it would get no wakes.
 * IS-NEW is whether `start` just created it.
 */
export function launchPiRoam(
  ports: SystemPorts,
  settings: SessionSettings,
  session: Session,
  isNew: boolean,
): Session {
  const { conversation, cwd, state, title } = session;
  if (state === "dead") {
    piRoam(ports, settings, { op: "restore", session: conversation });
  }
  if (!isNew) {
    piRoam(ports, settings, { op: "move", session: conversation, folder: cwd });
  }
  if (state === "dead" || session.missingMarkers) {
    piRoam(ports, settings, { op: "name", session: conversation, name: title });
  }
  const launched = state === "dead" || isNew;
  return { ...session, action: launched ? "started" : "kept" };
}

/**
 * Give the workspace's Pi Roam project the folder ROOT and the NAME of the workspace, and return a warning
 * when that failed. It has the folder FROM, which is ROOT when only the name changes. LAUNCH is what the
 * workspace sets.
 */
export function movePiRoamProject(
  ports: SystemPorts,
  launch: LaunchValues,
  { from, name, root }: { from: string; name: string; root: string },
): Problem[] {
  try {
    const settings = launchSettings(launch, readUserConfig()).harnesses;
    const request = { op: "project", project: name, folder: root, from } as const;
    if (piRoam(ports, settings, request, MOVE_MS).found !== true) {
      throw new Error("the server has none");
    }
    return [];
  } catch (error) {
    return [
      problem(
        "pi-roam-project-not-changed",
        `The Pi Roam project with the folder ${from} was not changed: ${errorMessage(error)}. ` +
          `On the server's page, give it the name ${name} and in its Session defaults the folder ${root}`,
        name,
      ),
    ];
  }
}

/**
 * Set the configured model and effort in the Session defaults of the workspace's project when one of
 * SESSIONS is live in Pi Roam, and return a warning when that failed.
 */
export function setRoamDefaults(
  ports: SystemPorts,
  sessionList: SessionList,
  settings: Pick<SessionSettings, "pi-roam">,
  sessions: { harness: string; state?: string | undefined }[],
): Problem[] {
  const { effort, model, server } = settings["pi-roam"];
  const isServed = sessions.some(({ harness, state }) => harness === "pi-roam" && state === "live");
  if (!isServed || (effort === undefined && model === undefined)) {
    return [];
  }
  const project = workspaceNameAt(sessionList.root);
  try {
    piRoam(ports, settings, {
      op: "defaults",
      project,
      folder: sessionList.root,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { thinking: effort }),
    });
    return [];
  } catch (error) {
    return [
      problem(
        "pi-roam-defaults-not-set",
        `Session defaults of ${project} not set: ${errorMessage(error)}`,
        server,
      ),
    ];
  }
}
