// Replaces a running wake server with the CLI installed over it. `process.execve` keeps the
// process ID, stdin and stdout, so the session keeps its connection to the server. The new process
// gets the old one's arguments, and what it cannot derive again through one environment variable.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { isCanonicalUuid, sha256Hex } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";

const STATE_VARIABLE = "COORDINATION_KIT_WAKE_STATE";
/** The installed CLI must identify itself within this time. */
const PROBE_MS = 10_000;

/** What a replaced server hands to the next one. Later releases must keep reading this format. */
interface ServerState {
  /** The conversation the server last found its session by, or null. */
  readonly conversation: string | null;
  /** Whether the client completed the MCP handshake, which it does once per connection. */
  readonly initialized: boolean;
  /** The last announced wake `seq`, or null before the first poll that read one. */
  readonly seen: number | null;
  /** The session whose wake file `seen` counts; absent from a server of an earlier release. */
  readonly session?: string;
  /** That session record's `joinedAt`; absent from a server of an earlier release. */
  readonly joinedAt?: string;
}

/** The state a replaced server left in `env`, or null in a server that Claude started. */
export function inheritedState(env: NodeJS.ProcessEnv): ServerState | null {
  const text = env[STATE_VARIABLE];
  if (text === undefined) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const state = isRecord(value) ? value : {};
  return {
    conversation: isCanonicalUuid(state.conversation) ? state.conversation : null,
    // The client sends no second handshake, so an unreadable state must not wait for one.
    initialized: state.initialized !== false,
    seen: Number.isSafeInteger(state.seen) ? (state.seen as number) : null,
    ...(typeof state.session === "string" ? { session: state.session } : {}),
    ...(typeof state.joinedAt === "string" ? { joinedAt: state.joinedAt } : {}),
  };
}

/** `env` for a child of a server, without the state only the next server reads. */
export function withoutServerState(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, [STATE_VARIABLE]: undefined };
}

/** Whether this platform can replace a running process. */
export const CAN_REPLACE = typeof process.execve === "function";

/** Whether the CLI at `entry` runs and reports `digest` as its own. */
function runs(entry: string, digest: string): boolean {
  try {
    const out = execFileSync(process.execPath, [entry, "--version", "--format", "json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: PROBE_MS,
    });
    const identity: unknown = JSON.parse(out);
    return isRecord(identity) && identity.distSha256 === digest;
  } catch {
    return false;
  }
}

/**
 * Returns a check, called once per poll, of whether the CLI at `entry` differs from the `running`
 * digest and can take over. It must be unchanged for two polls and run, so a partial or broken
 * install leaves the old server serving.
 */
export function replacementCheck(entry: string, running: string): () => boolean {
  let previous: string | undefined;
  return () => {
    let digest: string | undefined;
    try {
      digest = sha256Hex(readFileSync(entry));
    } catch {
      // The package is being replaced or is gone.
    }
    const settled = digest === previous;
    previous = digest;
    return digest !== undefined && digest !== running && settled && runs(entry, digest);
  };
}

/** Run the installed CLI in this process with the same arguments; returns only by throwing. */
export function replaceProcess(env: NodeJS.ProcessEnv, state: ServerState): void {
  process.execve!(
    process.execPath,
    [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    { ...env, [STATE_VARIABLE]: JSON.stringify(state) },
  );
}
