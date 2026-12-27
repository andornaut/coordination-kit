// The sessions of Pi Roam: workers of a background server, without a terminal. Coordination Kit's
// plugin serves a private socket in the server's data folder, one JSON line for each connection.
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";

import { withoutCaller } from "../../adapters/shared/caller.ts";
import { sessionArgs } from "../../core/address.ts";
import { launchSettings, type LaunchValues } from "../../core/configuration/launch.ts";
import { readUserConfig } from "../../core/configuration/userConfig.ts";
import { errorMessage } from "../../core/errors.ts";
import { CONVERSATION_ID_PATTERN, isRecord } from "../../core/validate.ts";
import type { SessionEntry, SessionList } from "../coordination.ts";
import { processFailure } from "../delivery/kitProcess.ts";
import { type Problem, problem } from "../problems.ts";
import { harnessMode } from "../sessions/plan.ts";
import type { Env, RoamRequest, Session, SessionSettings, SystemPorts } from "../types.ts";
import { kitCommand } from "../workspace.ts";

const START_MS = 60_000;
/** The socket's deadline for one request. */
const REQUEST_MS = 60_000;
const ROAM_STATES: ReadonlySet<string> = new Set(["idle", "working", "archived", "missing"]);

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
  // Its workers would pass the calling session's identity and ambient root to their commands.
  const childEnv = withoutCaller(env);
  delete childEnv.COORDINATION_KIT_ROOT;
  // Its output holds a sign-in link, so it is not read.
  const result = spawnSync("pi-roam", ["start", "--pi", name], {
    encoding: "utf8",
    env: childEnv,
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
  { root }: Pick<SessionList, "root">,
  settings: Pick<SessionSettings, "pi-roam">,
  request: RoamRequest,
): Record<string, unknown> {
  const { server } = settings["pi-roam"];
  let reply: unknown;
  try {
    reply = (ports.piRoam ?? askPiRoam)(server, request);
  } catch (error) {
    if (error instanceof MissingPiRoam) {
      throw error;
    }
    const folder = kitCommand(root, ports, "harness extension pi-roam");
    throw new Error(
      `Pi Roam server ${server} is unavailable: ${errorMessage(error)}. Run pi-roam start --pi ${server}. ` +
        `If it lacks Coordination Kit's plugin, run pi-roam plugin install "$(${folder})" --pi ${server}`,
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
 * Let the joined SESSION work in FOLDER, that of its project, unless its own
 * folder is in the workspace: the server relays the wakes of the workspaces that its sessions'
 * folders are in. Also set the Session defaults of the workspace's project. LAUNCH is what the workspace
 * sets. Gives why either failed, or undefined.
 */
export function placePiRoam(
  ports: SystemPorts,
  workspace: Pick<SessionList, "root">,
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
    piRoam(ports, workspace, settings, { op: "move", session, folder });
  } catch (error) {
    warnings.push(
      `The session may get no wakes: ${errorMessage(error)}. ` +
        "Permanently remove the session from Pi Roam, clean any registry membership with " +
        `session remove here, then recreate it at ${folder}`,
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
  sessionList: SessionList,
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
  let rows: Record<string, unknown>[];
  try {
    const ids = sessions.map(({ conversation }) => conversation);
    const found = piRoam(ports, sessionList, settings, { op: "list", sessions: ids }).sessions;
    if (!Array.isArray(found) || (ids.length > 0 && found.length === 0)) {
      throw new Error("Unexpected reply of the Pi Roam server");
    }
    const identities = new Set<string>();
    for (const row of found) {
      if (
        !isRecord(row) ||
        typeof row.session !== "string" ||
        !CONVERSATION_ID_PATTERN.test(row.session) ||
        identities.has(row.session) ||
        !ids.includes(row.session) ||
        typeof row.state !== "string" ||
        !ROAM_STATES.has(row.state)
      ) {
        throw new Error("Unexpected reply of the Pi Roam server");
      }
      identities.add(row.session);
    }
    if (identities.size !== new Set(ids).size) {
      throw new Error("Unexpected reply of the Pi Roam server");
    }
    rows = found as Record<string, unknown>[];
  } catch (error) {
    const reason = errorMessage(error);
    return sessions.map((session) => ({
      ...session,
      state: "blocked",
      problemCode: "pi-roam-unavailable",
      reason: `The session's state is unknown. ${reason}`,
    }));
  }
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
            `Pi Roam has no session ${session.conversation}. ` +
            `Run session remove ${sessionArgs(session)}, then session start to create another session`,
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

/**
 * Restore the archived SESSION, or keep the live one, and give it its title. IS-NEW is whether
 * `start` just created it.
 */
export function launchPiRoam(
  ports: SystemPorts,
  sessionList: SessionList,
  settings: SessionSettings,
  session: Session,
  isNew: boolean,
): Session {
  const { conversation, state, title } = session;
  if (state === "dead") {
    piRoam(ports, sessionList, settings, { op: "restore", session: conversation });
  }
  if (state === "dead" || session.missingMarkers) {
    piRoam(ports, sessionList, settings, { op: "name", session: conversation, name: title });
  }
  const launched = state === "dead" || isNew;
  return { ...session, action: launched ? "started" : "kept" };
}

/** The workspace's one Pi Roam project, named after the root's own project or else the root. */
export function roamProject({ roles, root }: SessionList): string {
  return (
    Object.values(roles).find(({ cwd }) => cwd === root)?.project ??
    basename(root).replaceAll(/[^A-Za-z0-9_-]/g, "-")
  );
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
  const project = roamProject(sessionList);
  try {
    piRoam(ports, sessionList, settings, {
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
      ? "the plugin of the Pi Roam server is older than this version. Update the Coordination Kit " +
        `that it came from, then run pi-roam plugin off andornaut.coordination-kit --pi ${server} ` +
        `and pi-roam plugin on andornaut.coordination-kit --pi ${server}`
      : reason;
    const subject = isOutdated ? server : project;
    return [problem("pi-roam-defaults-not-set", `Session defaults not set: ${message}`, subject)];
  }
}
