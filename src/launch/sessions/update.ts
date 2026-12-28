// Before a launch, update the harnesses whose sessions it starts. A failure, as without a network,
// is a warning, and the installed version starts.
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { withoutCaller } from "../../adapters/shared/caller.ts";
import { userStateDirectory } from "../../core/configuration/findWorkspace.ts";
import { errorMessage } from "../../core/errors.ts";
import { holdLockAsync, type LockHandle } from "../../core/files/lock.ts";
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
export async function updateHarness(
  harness: Harness,
  env: Env,
  timeout = TIMEOUT_MS,
): Promise<void> {
  const [file, ...args] = COMMANDS[harness]!;
  const running = run(file, args, { env: withoutCaller(env), timeout });
  running.child.stdin?.end();
  try {
    await running;
  } catch (error) {
    const {
      killed,
      stderr = "",
      stdout = "",
    } = error as { killed?: boolean; stderr?: string; stdout?: string };
    const said = killed
      ? `stopped after ${timeout / 1000} s`
      : (stderr.trim() || stdout.trim()).split("\n").at(-1);
    throw new Error(`${[file, ...args].join(" ")}: ${said || errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** The user's lock for the update of HARNESS: two installers at once can break it. */
function holdUpdate(harness: Harness): Promise<LockHandle> {
  const directory = userStateDirectory();
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const path = join(directory, `update-${harness}.lock`);
  return holdLockAsync(path, { timeoutSeconds: TIMEOUT_MS / 1000 });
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
    let lock: LockHandle | undefined;
    try {
      lock = await holdUpdate(harness);
      // The update restarts the app server, which would end the turns in it.
      if (harness === "codex" && (await (ports.codexBusy ?? codexBusy)(codexControlSocket))) {
        return [];
      }
      // A download can take minutes, and an installer that is interrupted can leave a broken harness.
      ports.notice?.(`updating ${harness}`);
      await (ports.updateHarness ?? updateHarness)(harness, ports.env ?? process.env);
      return [];
    } catch (error) {
      return [problem("harness-not-updated", `not updated: ${errorMessage(error)}`, harness)];
    } finally {
      lock?.release();
    }
  };
  return (await Promise.all(known.map(update))).flat();
}
