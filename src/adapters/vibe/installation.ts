import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { commandFile, isExecutable } from "../shared/commandFile.ts";

/** The files of an installed Vibe that only its own virtual environment has beside its command. */
interface VibeInstallation {
  /** The `vibe` command. */
  readonly vibe: string;
  readonly python: string;
  /** The app server, which speaks JSON-RPC on its input and output. */
  readonly server: string;
}

/** The Vibe on the PATH of ENV, or null without one or when it is not installed as uv and pipx do. */
export function vibeInstallation(env: NodeJS.ProcessEnv): VibeInstallation | null {
  const vibe = commandFile(env, "vibe");
  if (vibe === null) {
    return null;
  }
  const directory = dirname(realpathSync(vibe));
  // The link of this Python to another one stays: its place names the environment.
  const [python, server] = ["python3", "vibe-app-server"].map((name) => join(directory, name));
  return [python!, server!].every(isExecutable) ? { python: python!, server: server!, vibe } : null;
}
