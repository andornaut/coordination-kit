// How Grok Build starts with the kit's companion (src/grok.ts) beside it, which gives it its wakes.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { grokHome } from "../../adapters/grok/session.ts";
import type { ModelConfig } from "../../core/configuration/launch.ts";
import type { Env, Session, SystemPorts } from "../types.ts";
import { kitCommand, laterFile } from "../workspace.ts";

/**
 * `exec` keeps the name `grok` of the pane's command, and makes Grok the parent of the companion. The
 * companion gets the configuration that Grok gets, and the same command line.
 */
const START = `node=$1 kit=$2 root=$3 models=$4
shift 4
config=$("$node" "$kit" config "$models") && export GROK_CONFIG="$config"
"$node" "$kit" wake $$ "$root" "$@" </dev/null >/dev/null 2>&1 &
exec "$@"`;

/**
 * The socket of the leader that the next window of CONVERSATION shares with the second windows of its wakes
 * alone. Each launch has another one: a leader outlives its last window by about 11 seconds and keeps the
 * model of its start, so a new window with another model would run without it. The name is short, because the
 * path of a socket has at most about 100 characters.
 */
function leaderSocket(env: Env, conversation: string): string {
  const home = grokHome(env);
  if (home === null) {
    throw new Error("Grok needs an absolute HOME or GROK_HOME");
  }
  const own = `leader-kit-${conversation.slice(0, 8)}-`;
  // A leader leaves its lock files.
  for (const name of existsSync(home) ? readdirSync(home) : []) {
    if (name.startsWith(own)) {
      rmSync(join(home, name), { force: true });
    }
  }
  return join(home, `${own}${Date.now().toString(36)}.sock`);
}

/**
 * What a launch of the Grok SESSION in ROOT needs, with the model and effort of MODELS. A kit without the
 * companion launches Grok alone.
 */
export function grokLaunch(
  root: string,
  ports: Pick<SystemPorts, "entry" | "env">,
  { conversation }: Pick<Session, "conversation">,
  { effort, model }: ModelConfig,
): Pick<Session, "leader" | "relay" | "rules"> {
  const kit = laterFile(root, ports, "grok.js");
  const command = [process.execPath, String(kit), root, JSON.stringify({ effort, model })];
  return {
    leader: leaderSocket(ports.env ?? process.env, conversation),
    ...(kit === null ? {} : { relay: ["/bin/sh", "-c", START, "sh", ...command] }),
    // A launch gives its conversation the instructions by a message. One that the user starts with /new gets none.
    rules:
      "Coordination Kit runs this session. If a conversation begins without a notice of Coordination Kit, " +
      `first run \`${kitCommand(root, ports, "session join")}\` and follow what it prints.`,
  };
}

/** Whether the command line ARGV is of a Grok window that the kit opened. */
export const ofKit = (argv: readonly string[]): boolean =>
  argv.some((word) => /\/leader-kit-[0-9a-f]{8}-[0-9a-z]+\.sock$/u.test(word));
