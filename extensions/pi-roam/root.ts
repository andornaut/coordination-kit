// The Coordination Kit root the plugin serves, for the relay and the socket. It imports nothing of
// Pi Roam, so a test can load it.
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const ROOT_VARIABLE = "COORDINATION_KIT_PI_ROAM_ROOT";

/**
 * The root a nonempty COORDINATION_KIT_PI_ROAM_ROOT in `env` names, an absolute path with a
 * coordination-kit.json; unset, the folder that holds the node_modules with the package `pkg`.
 * Without a root, the reason. An invalid value never falls back to the package's folder.
 */
export function resolveRoot(
  pkg: string,
  env: NodeJS.ProcessEnv,
): { readonly root: string } | { readonly reason: string } {
  const value = env[ROOT_VARIABLE];
  if (value !== undefined && value !== "") {
    if (!isAbsolute(value)) {
      return { reason: `${ROOT_VARIABLE} ${value} is not an absolute path` };
    }
    return existsSync(join(value, "coordination-kit.json"))
      ? { root: resolve(value) }
      : { reason: `${ROOT_VARIABLE} ${value} holds no coordination-kit.json` };
  }
  const modules = resolve(pkg, "..", "..");
  const root = dirname(modules);
  return basename(modules) === "node_modules" && existsSync(join(root, "coordination-kit.json"))
    ? { root }
    : { reason: `no coordination-kit.json beside the node_modules that holds ${pkg}` };
}
