// Endpoint selection is separate from socket availability, authentication and readiness.
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

interface CodexControlSocketEndpoint {
  readonly path: string;
  readonly source: "environment" | "managed";
}

/**
 * A configured Codex control socket path that is not a nonempty absolute path. `source` names the
 * setting: `CODEX_CONTROL_SOCKET`, or `HOME` for the managed path.
 */
export class ControlSocketPathError extends Error {
  readonly source: CodexControlSocketEndpoint["source"];

  constructor(source: CodexControlSocketEndpoint["source"]) {
    super(
      source === "environment"
        ? "CODEX_CONTROL_SOCKET must be a nonempty absolute path without NUL bytes"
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

/** Select a path without reading it. Explicit invalid configuration never falls back. */
export function resolveCodexControlSocket({
  env,
}: {
  readonly env: NodeJS.ProcessEnv;
}): CodexControlSocketEndpoint {
  if (Object.hasOwn(env, "CODEX_CONTROL_SOCKET")) {
    return endpoint("environment", env.CODEX_CONTROL_SOCKET);
  }
  if (!absolutePath(env.HOME)) {
    throw new ControlSocketPathError("managed");
  }
  return endpoint("managed", join(env.HOME, ".codex/app-server-control/app-server-control.sock"));
}

/** The most bytes that the platform takes as the path of a socket. */
const SOCKET_PATH_LIMIT = process.platform === "darwin" ? 103 : 107;

/**
 * The path to connect to for the control socket PATH. Codex leaves a link at a path that is too long
 * for a socket, to a shorter one.
 */
export function socketTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Why the control socket PATH, which did not answer, does not. */
export function unansweredSocket(path: string): string {
  const target = socketTarget(path);
  const bytes = Buffer.byteLength(target);
  return bytes > SOCKET_PATH_LIMIT
    ? `the Codex control socket path ${target} has ${bytes} bytes, more than the ` +
        `${SOCKET_PATH_LIMIT} that this platform allows. Set CODEX_CONTROL_SOCKET to a shorter path`
    : "the Codex control socket does not answer";
}
