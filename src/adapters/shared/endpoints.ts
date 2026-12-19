// Endpoint selection is separate from socket availability, authentication and readiness.
import { isAbsolute, join } from "node:path";

export interface CodexControlSocketOptions {
  /** The environment: `CODEX_CONTROL_SOCKET`, and `HOME` when `home` is absent. */
  readonly env: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly controlSocket?: string;
}

export interface CodexControlSocketEndpoint {
  readonly path: string;
  readonly source: "option" | "environment" | "managed";
}

const INVALID_PATH = "Codex control socket must be a nonempty absolute path without NUL bytes";

/**
 * A configured Codex control socket path that is not a nonempty absolute path. `source` names the
 * setting: the option, `CODEX_CONTROL_SOCKET`, or `HOME` for the managed path.
 */
export class ControlSocketPathError extends Error {
  readonly source: CodexControlSocketEndpoint["source"];

  constructor(source: CodexControlSocketEndpoint["source"]) {
    super(
      source === "environment"
        ? "CODEX_CONTROL_SOCKET must be a nonempty absolute path without NUL bytes"
        : source === "managed"
          ? "HOME must be an absolute path to locate the managed Codex control socket"
          : INVALID_PATH,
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
export function resolveCodexControlSocket(
  options: CodexControlSocketOptions,
): CodexControlSocketEndpoint {
  const { env } = options;
  if (options.controlSocket !== undefined) {
    return endpoint("option", options.controlSocket);
  }
  if (Object.hasOwn(env, "CODEX_CONTROL_SOCKET")) {
    return endpoint("environment", env.CODEX_CONTROL_SOCKET);
  }
  const home = options.home ?? env.HOME;
  if (!absolutePath(home)) {
    throw new ControlSocketPathError("managed");
  }
  return endpoint("managed", join(home, ".codex/app-server-control/app-server-control.sock"));
}
