// Endpoint selection is separate from socket availability, authentication and readiness.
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
