// The socket of Coordination Kit's plugin in a Pi Roam server: a private one in the server's data
// folder, which takes one JSON line for each connection and answers with one.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { PLUGIN_PROTOCOL } from "../../../extensions/pi-roam/protocol.ts";
import workspacePackage from "../../../package.json" with { type: "json" };
import { olderVersion } from "../../core/cli/version.ts";
import { errorMessage } from "../../core/errors.ts";
import { isRecord } from "../../core/validate.ts";

const PLUGIN_SOURCE = `git:github.com/andornaut/coordination-kit@v${workspacePackage.version}`;
const RELEASES = "https://github.com/andornaut/coordination-kit/releases/download";
/** Installs the plugin on SERVER. Without a terminal Pi Roam installs only with --yes. */
const installCommand = (server: string): string =>
  `pi-roam plugin install ${PLUGIN_SOURCE} --yes --pi ${server}`;
/** Replaces the plugin of another version, over which Pi Roam does not install this one. */
const replaceCommands = (server: string): string =>
  `pi-roam plugin sources --pi ${server} to see its source, ` +
  `pi-roam plugin remove SOURCE --pi ${server} and then ${installCommand(server)}`;

/** Send stdin to the socket argv[1] and print the reply, or fail with the socket's error code. */
const ASK = `
const connection = require("node:net").connect(process.argv[1]);
process.stdin.pipe(connection, { end: false });
connection.on("error", ({ code }) => { console.error(code); process.exit(1); });
connection.pipe(process.stdout);
`;

/** An error whose message says all there is to do. */
class RoamRefusal extends Error {}

/** The `pi-roam` command is missing, so nothing is known about its server. */
export class MissingPiRoam extends RoamRefusal {
  constructor() {
    super("The pi-roam command is not on the PATH of this process");
  }
}

/** Upgrades the kit of the workspace to the release VERSION, as a newer plugin serves other workspaces too. */
const upgradeCommands = (version: unknown): string => {
  const release = `${RELEASES}/v${String(version)}/coordination-kit-${String(version)}.tgz`;
  return (
    "Upgrade Coordination Kit in this workspace: run in its root " +
    `npx --yes --ignore-scripts ${release} init, or with "kit": "path" ` +
    `npm install --global --ignore-scripts ${release}`
  );
};

/** The plugin of SERVER, of the release VERSION, has another PROTOCOL than this kit. */
export class OtherPlugin extends RoamRefusal {
  constructor(server: string, protocol: number, version: unknown) {
    super(
      protocol < PLUGIN_PROTOCOL
        ? `The plugin of Pi Roam server ${server} is too old for this kit. Run ${replaceCommands(server)}`
        : `The plugin of Pi Roam server ${server} needs a newer kit: protocol ${protocol}, this kit ` +
            `${PLUGIN_PROTOCOL}. ${upgradeCommands(version)}`,
    );
  }
}

/** The most bytes in the path of a Unix socket, which the system limits. */
const SOCKET_BYTES = process.platform === "darwin" ? 103 : 107;

/** How a child process ended. */
interface Ended {
  readonly error?: Error;
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

const failure = ({ error, status, stderr }: Ended): string =>
  stderr?.trim() || error?.message || `exit ${status}`;

/** The socket of the Pi Roam server NAME. The `pi-roam` command of ENV has MS to tell it. */
export function roamSocket(name: string, env: NodeJS.ProcessEnv, ms: number): string {
  const paths = spawnSync("pi-roam", ["paths", "--pi", name, "--json"], {
    encoding: "utf8",
    env,
    timeout: ms,
  });
  if ((paths.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new MissingPiRoam();
  }
  if (paths.status !== 0) {
    throw new Error(`pi-roam paths failed: ${failure(paths)}`);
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
  const socket = join(data, "coordination-kit.sock");
  if (Buffer.byteLength(socket) > SOCKET_BYTES) {
    throw new RoamRefusal(
      `Pi Roam server ${name} cannot be reached: the path of its socket has ${Buffer.byteLength(socket)} ` +
        `bytes and the system allows ${SOCKET_BYTES}: ${socket}. Use a shorter server name or data folder`,
    );
  }
  return socket;
}

/** The command that sends REQUEST to SOCKET and prints the reply. Its end cancels a review. */
export const roamCommand = (socket: string, request: object) => ({
  args: ["-e", ASK, socket],
  file: process.execPath,
  input: `${JSON.stringify(request)}\n`,
});

/** The reply that the command of `roamCommand` printed. */
export function roamAnswer(ended: Ended): unknown {
  if (ended.status !== 0) {
    throw new Error(`its socket does not answer: ${failure(ended)}`);
  }
  try {
    return JSON.parse(ended.stdout);
  } catch {
    throw new Error("its socket gave no JSON reply");
  }
}

/** ERROR of a request to SERVER with what to do about it. */
export function roamError(server: string, error: unknown): Error {
  if (error instanceof RoamRefusal) {
    return error;
  }
  return new Error(
    `Pi Roam server ${server} is unavailable: ${errorMessage(error)}. Run pi-roam start --pi ${server}. ` +
      `If it lacks Coordination Kit's plugin, run ${installCommand(server)}`,
    { cause: error },
  );
}

/** The REPLY of SERVER to a request with the operation OP, unless it refused or its plugin has another protocol. */
export function roamResult(server: string, op: string, reply: unknown): Record<string, unknown> {
  const answer = isRecord(reply) ? reply : {};
  // Before 0.56.0 the plugin gave neither protocol nor version.
  const protocol = typeof answer.protocol === "number" ? answer.protocol : 0;
  if (protocol !== PLUGIN_PROTOCOL) {
    throw new OtherPlugin(server, protocol, answer.version);
  }
  if (answer.ok !== true) {
    throw new RoamRefusal(`Pi Roam server ${server} refused ${op}: ${String(answer.error)}`);
  }
  return answer;
}

/** What to do when the plugin that gave REPLY works but is of another release than this kit, or null. */
export function otherRelease(server: string, { version }: Record<string, unknown>): string | null {
  const own = workspacePackage.version;
  if (version === own) {
    return null;
  }
  const plugin = `The plugin of Pi Roam server ${server} is version ${String(version)}`;
  return olderVersion(String(version), own)
    ? `${plugin}, older than this kit, ${own}. Run ${replaceCommands(server)}`
    : `${plugin}, newer than this kit, ${own}. ${upgradeCommands(version)}`;
}
