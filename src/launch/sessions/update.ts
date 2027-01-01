// Before a launch, update the harnesses whose sessions it starts. A failure, as without a network,
// is a warning, and the installed version starts.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { withoutCaller } from "../../adapters/shared/caller.ts";
import { commandLines } from "../../adapters/shared/process.ts";
import { userStateDirectory } from "../../core/configuration/findWorkspace.ts";
import { errorMessage } from "../../core/errors.ts";
import { holdLockAsync, LockBusy, type LockHandle } from "../../core/files/lock.ts";
import { GRACE_MS, runWithin } from "../../core/runWithin.ts";
import type { Harness } from "../../registry/schema.ts";
import { codexBusy } from "../codex/thread.ts";
import type { SessionList } from "../coordination.ts";
import { ofKit } from "../grok/companion.ts";
import { type Problem, problem } from "../problems.ts";
import { codexSocket } from "../sessionList.ts";
import type { Env, Ports, WorkspaceSettings } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

/** Enough for a slow download, because an installer that is killed can leave a broken harness. */
const TIMEOUT_MS = 5 * 60_000;

/** Pi Roam is absent: its sessions run in a server, whose restart would interrupt all of them. */
const COMMANDS: { readonly [Name in Harness]?: readonly [string, ...string[]] } = {
  claude: ["claude", "update"],
  codex: ["codex", "update"],
  grok: ["grok", "update"],
  pi: ["pi", "update", "--self"],
  vibe: ["uv", "tool", "upgrade", "mistral-vibe"],
};

/** Run the update of HARNESS, or throw with the last line that it printed. */
export async function updateHarness(
  harness: Harness,
  env: Env,
  timeout = TIMEOUT_MS,
  grace = GRACE_MS,
): Promise<void> {
  const [file, ...args] = COMMANDS[harness]!;
  const command = [file, ...args].join(" ");
  const { late, status, stderr, stdout } = await runWithin(file, args, {
    env: withoutCaller(env),
    grace,
    timeout,
  }).catch((error: unknown) => {
    throw new Error(`${command}: ${errorMessage(error)}`, { cause: error });
  });
  if (late) {
    throw new Error(`${command}: stopped after ${timeout / 1000} s`);
  }
  if (status !== 0) {
    const said = stderr.trim() || stdout.trim();
    throw new Error(`${command}: ${said.split("\n").at(-1) || `ended with status ${status}`}`);
  }
}

/**
 * The user's lock for the update of HARNESS: two installers at once can break it. WAITS is called
 * when another update has it, which then has TIMEOUT-SECONDS to end.
 */
async function holdUpdate(
  harness: Harness,
  waits: () => void,
  timeoutSeconds = TIMEOUT_MS / 1000,
): Promise<LockHandle> {
  const directory = userStateDirectory();
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const path = join(directory, `update-${harness}.lock`);
  try {
    return await holdLockAsync(path, { nonBlocking: true });
  } catch (error) {
    if (!(error instanceof LockBusy)) {
      throw error;
    }
  }
  waits();
  return holdLockAsync(path, { timeoutSeconds });
}

/**
 * Update each of HARNESSES at once, unless the user turned it off. Refuses first when another command is
 * changing sessions, as the launch that follows would.
 */
export async function updateHarnesses(
  ports: Ports,
  { autoUpdate }: WorkspaceSettings,
  sessionList: SessionList,
  harnesses: Iterable<Harness>,
): Promise<Problem[]> {
  const known = autoUpdate ? [...new Set(harnesses)].filter((name) => name in COMMANDS) : [];
  if (known.length === 0) {
    return [];
  }
  await withWorkspaceLifecycle(
    workspaceLayout(sessionList),
    async () => undefined,
    ports.lockWaits?.lifecycle,
  );
  const update = async (harness: Harness): Promise<Problem[]> => {
    let lock: LockHandle | undefined;
    try {
      lock = await holdUpdate(
        harness,
        () => ports.notice?.(`waiting for another command that updates ${harness}`),
        ports.lockWaits?.update,
      );
      // The update restarts the app server, which would end the turns in it.
      if (harness === "codex" && (await (ports.codexBusy ?? codexBusy)(codexSocket(sessionList)))) {
        return [];
      }
      // After it, a running leader of Grok restarts, which would end the turns of its window.
      if (harness === "grok" && commandLines("grok").some(ofKit)) {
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
