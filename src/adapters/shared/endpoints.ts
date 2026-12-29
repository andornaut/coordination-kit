// Endpoint selection is separate from socket availability, authentication and readiness.
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

interface CodexControlSocketEndpoint {
  readonly path: string;
  readonly source: "environment" | "managed";
}

/**
 * No usable setting gives the Codex control socket path. `source` names the setting:
 * `CODEX_CONTROL_SOCKET`, or `HOME` for the managed path, which can also be UNSET.
 */
export class ControlSocketPathError extends Error {
  readonly source: CodexControlSocketEndpoint["source"];

  constructor(source: CodexControlSocketEndpoint["source"], unset = false) {
    super(
      source === "environment"
        ? "CODEX_CONTROL_SOCKET must be a nonempty absolute path without NUL bytes"
        : unset
          ? "HOME is not set, and the default path of the Codex control socket is in it"
          : "HOME must be an absolute path to locate the managed Codex control socket",
    );
    this.name = "ControlSocketPathError";
    this.source = source;
  }
}

function absolutePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0");
}

function endpoint(
  source: CodexControlSocketEndpoint["source"],
  path: unknown,
): CodexControlSocketEndpoint {
  if (!absolutePath(path)) {
    throw new ControlSocketPathError(source);
  }
  return { path, source };
}

/**
 * Select the path. Explicit invalid configuration never falls back. A configured path that leads to the
 * same socket as the managed one gives the managed one: Codex takes any other spelling for a remote
 * server, and then refuses the options of the permission mode.
 */
export function resolveCodexControlSocket({
  env,
}: {
  readonly env: NodeJS.ProcessEnv;
}): CodexControlSocketEndpoint {
  const managed = absolutePath(env.HOME)
    ? join(env.HOME, ".codex/app-server-control/app-server-control.sock")
    : undefined;
  if (Object.hasOwn(env, "CODEX_CONTROL_SOCKET")) {
    const { path, source } = endpoint("environment", env.CODEX_CONTROL_SOCKET);
    const same = managed !== undefined && socketTarget(managed) === socketTarget(path);
    return { path: same ? managed : path, source };
  }
  if (managed === undefined) {
    throw new ControlSocketPathError("managed", !env.HOME);
  }
  return endpoint("managed", managed);
}

/** The path of the Codex control socket, or why no setting gives one. */
export type ControlSocket = string | { readonly reason: string };

/** The Codex control socket by the settings of ENV. Only what involves Codex needs its path. */
export function codexControlSocket(env: NodeJS.ProcessEnv): ControlSocket {
  try {
    return resolveCodexControlSocket({ env }).path;
  } catch (error) {
    if (error instanceof ControlSocketPathError) {
      return { reason: error.message };
    }
    throw error;
  }
}

/** The most bytes that the platform takes as the path of a socket. */
const SOCKET_PATH_LIMIT = process.platform === "darwin" ? 103 : 107;

/**
 * The path to connect to for the control socket PATH. Codex leaves a link at a path that is too long
 * for a socket, to a shorter one.
 */
export function socketTarget(path: string): string {
  try {
    // The other form stops at the first link to a socket that leads to another link.
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** Why the Codex control socket SOCKET, which did not answer, does not. */
export function unansweredSocket(socket: ControlSocket): string {
  if (typeof socket !== "string") {
    return socket.reason;
  }
  const target = socketTarget(socket);
  const bytes = Buffer.byteLength(target);
  return bytes > SOCKET_PATH_LIMIT
    ? `the Codex control socket path ${target} has ${bytes} bytes, more than the ` +
        `${SOCKET_PATH_LIMIT} that this platform allows. Set CODEX_CONTROL_SOCKET to a shorter path`
    : "the Codex control socket does not answer";
}
