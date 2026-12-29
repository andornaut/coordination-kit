// The sessions of Pi Roam: workers of a background server, without a terminal. Coordination Kit's
// plugin serves a private socket in the server's data folder, one JSON line for each connection.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import workspacePackage from "../../../package.json" with { type: "json" };
import { withoutCaller } from "../../adapters/shared/caller.ts";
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
import { readWorkspaceSettings } from "../workspaceSettings.ts";

const START_MS = 60_000;
const PLUGIN_SOURCE = `git:github.com/andornaut/coordination-kit@v${workspacePackage.version}`;
/** Installs the plugin on SERVER. Without a terminal Pi Roam installs only with --yes. */
const installCommand = (server: string): string =>
  `pi-roam plugin install ${PLUGIN_SOURCE} --yes --pi ${server}`;
/** Replaces the plugin of another version, over which Pi Roam does not install this one. */
const replaceCommands = (server: string): string =>
  `pi-roam plugin sources --pi ${server} to see its source, ` +
  `pi-roam plugin remove SOURCE --pi ${server} and then ${installCommand(server)}`;
/** Allow time for the server to stop an active turn before archiving (STOP_MS in socket.ts). */
const REQUEST_MS = 30_000;
/** A move or rename of the workspace waits no longer than this. */
const MOVE_MS = 5_000;

/** Print the reply to argv[2] from the socket argv[1], or fail with the socket's error code. */
const ASK = `
const connection = require("node:net").connect(process.argv[1]);
connection.on("connect", () => connection.write(process.argv[2] + "\\n"));
connection.on("error", ({ code }) => { console.error(code); process.exitCode = 1; });
connection.pipe(process.stdout);
`;

/** The `pi-roam` command is missing, so nothing is known about its server. */
export class MissingPiRoam extends Error {
  constructor() {
    super("The pi-roam command is not on the PATH of this process");
  }
}

/** The most bytes in the path of a Unix socket, which the system limits. */
const SOCKET_BYTES = process.platform === "darwin" ? 103 : 107;

/** The path of the server's socket is too long, so nothing can connect to it. */
class LongSocketPath extends Error {
  constructor(name: string, socket: string) {
    super(
      `Pi Roam server ${name} cannot be reached: the path of its socket has ${Buffer.byteLength(socket)} ` +
        `bytes and the system allows ${SOCKET_BYTES}: ${socket}. Use a shorter server name or data folder`,
    );
  }
}

const sockets = new Map<string, string>();

/**
 * Send REQUEST to the Pi Roam server NAME, and return its reply. The planning reads synchronously.
 * Each child process has MS to answer.
 */
export function askPiRoam(name: string, request: RoamRequest, ms = REQUEST_MS): unknown {
  const options = { encoding: "utf8", timeout: ms } as const;
  let socket = sockets.get(name);
  if (socket === undefined) {
    const paths = spawnSync("pi-roam", ["paths", "--pi", name, "--json"], options);
    if ((paths.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      throw new MissingPiRoam();
    }
    if (paths.status !== 0) {
      throw new Error(`pi-roam paths failed: ${processFailure(paths)}`);
    }
    let data: unknown;
    try {
      ({ data } = JSON.parse(paths.stdout) as { data?: unknown });
    } catch {
      // Reported below.
    }
    if (typeof data !== "string" || !data) {
      throw new Error("pi-roam paths printed no data folder");
    }
    socket = join(data, "coordination-kit.sock");
    if (Buffer.byteLength(socket) > SOCKET_BYTES) {
      throw new LongSocketPath(name, socket);
    }
    sockets.set(name, socket);
  }
  const reply = spawnSync(process.execPath, ["-e", ASK, socket, JSON.stringify(request)], options);
  if (reply.status !== 0) {
    throw new Error(`its socket does not answer: ${processFailure(reply)}`);
  }
  try {
    return JSON.parse(reply.stdout);
  } catch {
    throw new Error("its socket gave no JSON reply");
  }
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
  let reply: unknown;
  try {
    reply = (ports.piRoam ?? askPiRoam)(server, request, ms);
  } catch (error) {
    if (error instanceof MissingPiRoam || error instanceof LongSocketPath) {
      throw error;
    }
    throw new Error(
      `Pi Roam server ${server} is unavailable: ${errorMessage(error)}. Run pi-roam start --pi ${server}. ` +
        `If it lacks Coordination Kit's plugin, run ${installCommand(server)}. ` +
        `If it has another version of it, run ${replaceCommands(server)}`,
      { cause: error },
    );
  }
  if (!isRecord(reply) || reply.ok !== true) {
    const reason = isRecord(reply) ? String(reply.error) : "unexpected reply";
    throw new Error(`Pi Roam server ${server} refused ${request.op}: ${reason}`);
  }
  return reply;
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

/** The sessions ENTRIES as their server reports them. An archived one is stopped. */
export function observePiRoam(
  ports: SystemPorts,
  settings: SessionSettings,
  entries: SessionEntry[],
): Session[] {
  const sessions = entries.map(({ address, conversation, cwd, lead, name, title }) => ({
    name,
    title,
    address,
    lead,
    harness: "pi-roam" as const,
    conversation,
    cwd,
    mode: harnessMode(settings, "pi-roam"),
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
    const [first] = sessions;
    // They share the server, so one of them says what to do.
    const cause = (session: Session): string =>
      session === first ? reason : `The cause is that of ${sessionLabel(first!)}`;
    return sessions.map((session) => ({
      ...session,
      state: "blocked",
      problemCode: "pi-roam-unavailable",
      reason: `The session's state is unknown. ${cause(session)}`,
    }));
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
          ...(row.name === session.title ? {} : { missingMarkers: true }),
        };
      case "archived":
        return { ...session, state: "dead" };
      case undefined:
      case "missing":
        return {
          ...session,
          state: "blocked",
          reason:
            `Pi Roam server ${settings["pi-roam"].server} has no session ${session.conversation}. If the session is ` +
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
  const [session] = observePiRoam(ports, readWorkspaceSettings(root), [entry]);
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
    const reason = errorMessage(error);
    const isOutdated = reason.endsWith("unknown op defaults");
    const message = isOutdated
      ? `the plugin of the Pi Roam server is older than this version. Run ${replaceCommands(server)}`
      : reason;
    return [
      problem(
        "pi-roam-defaults-not-set",
        `Session defaults of ${project} not set: ${message}`,
        server,
      ),
    ];
  }
}
