// The command line that starts Vibe with the kit's relay (src/vibe.ts) as its app server, through the
// launcher function of Vibe's own installation.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import { vibeInstallation } from "../../adapters/vibe/installation.ts";
import type { Env, Session, SystemPorts } from "../types.ts";
import { laterCli } from "../workspace.ts";

/** Runs the Vibe of argv[1] with the app server that the words up to `--` are, else as its command does. */
const START = `import os, sys
vibe, *words = sys.argv[1:]
end = words.index("--")
args = words[end + 1:]
sys.argv = [vibe, *args]
try:
    from vibe.cli.launcher import exec_rust_cli
    exec_rust_cli(args, app_server_cmd=words[:end])
except Exception:
    pass
os.execv(vibe, [vibe, *args])
`;

/**
 * The words that replace `vibe` in the launch of SESSION, or undefined when the relay cannot run with the
 * installed Vibe. The relay names a new conversation.
 */
export function relayArgs(
  root: string,
  ports: Pick<SystemPorts, "entry">,
  env: Env,
  { conversation, create, title }: Pick<Session, "conversation" | "create" | "title">,
): string[] | undefined {
  const found = vibeInstallation(env);
  const relay = join(dirname(realpathSync(laterCli(root, ports))), "vibe.js");
  if (found === null || !existsSync(relay)) {
    return undefined;
  }
  const { python, server, vibe } = found;
  const command = [process.execPath, relay, root, server, conversation, ...(create ? [title] : [])];
  return [python, "-I", "-c", START, vibe, ...command, "--"];
}
