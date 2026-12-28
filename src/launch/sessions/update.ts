// Before a launch, update the harnesses whose sessions it starts. A failure, as without a network,
// is a warning, and the installed version starts.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { withoutCaller } from "../../adapters/shared/caller.ts";
import { errorMessage } from "../../core/errors.ts";
import type { Harness } from "../../registry/schema.ts";
import { codexBusy } from "../codex/thread.ts";
import type { SessionList } from "../coordination.ts";
import { type Problem, problem } from "../problems.ts";
import type { Env, Ports, WorkspaceSettings } from "../types.ts";

/** Enough for a slow download, because an installer that is killed can leave a broken harness. */
const TIMEOUT_MS = 5 * 60_000;

/** Pi Roam is absent: its sessions run in a server, whose restart would interrupt all of them. */
const COMMANDS: { readonly [Name in Harness]?: readonly [string, ...string[]] } = {
  claude: ["claude", "update"],
  codex: ["codex", "update"],
  pi: ["pi", "update", "--self"],
  vibe: ["uv", "tool", "upgrade", "mistral-vibe"],
};

const run = promisify(execFile);

/** Run the update of HARNESS, or throw with the last line that it printed. */
export async function updateHarness(harness: Harness, env: Env): Promise<void> {
  const [file, ...args] = COMMANDS[harness]!;
  const running = run(file, args, { env: withoutCaller(env), timeout: TIMEOUT_MS });
  running.child.stdin?.end();
  try {
    await running;
  } catch (error) {
    const { stderr = "", stdout = "" } = error as { stderr?: string; stdout?: string };
    const said = (stderr.trim() || stdout.trim()).split("\n").at(-1);
    throw new Error(`${[file, ...args].join(" ")}: ${said || errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** Update each of HARNESSES at once, unless the user turned it off. */
export async function updateHarnesses(
  ports: Ports,
  { autoUpdate }: WorkspaceSettings,
  { codexControlSocket }: SessionList,
  harnesses: Iterable<Harness>,
): Promise<Problem[]> {
  const known = autoUpdate ? [...new Set(harnesses)].filter((name) => name in COMMANDS) : [];
  const update = async (harness: Harness): Promise<Problem[]> => {
    try {
      // The update restarts the app server, which would end the turns in it.
      if (harness === "codex" && (await (ports.codexBusy ?? codexBusy)(codexControlSocket))) {
        return [];
      }
      await (ports.updateHarness ?? updateHarness)(harness, ports.env ?? process.env);
      return [];
    } catch (error) {
      return [problem("harness-not-updated", `not updated: ${errorMessage(error)}`, harness)];
    }
  };
  return (await Promise.all(known.map(update))).flat();
}
