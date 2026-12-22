// Whether a session runs: its wake server's process lives (Claude), the Codex control socket lists
// its thread as loaded (Codex), or its live marker exists (Mistral). A Claude session that never
// started a wake server runs while its conversation exists.
// Checked only when a wake target is chosen, by `crew check` and by `app retire`.
import { existsSync, statSync } from "node:fs";
import { performance } from "node:perf_hooks";

import { claudeProjectsDir, transcriptPath } from "../../adapters/claude/lineage.ts";
import { wakeServerPath } from "../../adapters/claude/wakeFile.ts";
import { wakeServerLive } from "../../adapters/claude/wakeServer.ts";
import { loadedThreads } from "../../adapters/codex/rebind.ts";
import { connectControl, type RpcClient } from "../../adapters/codex/rpc.ts";
import { mistralSessionView } from "../../adapters/mistral/session.ts";
import { resolveCodexControlSocket } from "../../adapters/shared/endpoints.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import type { SessionRecord } from "../../registry/schema.ts";

/** How long the Codex control socket has to answer. */
const PROBE_MS = 5000;

export interface RunningContext {
  readonly layout: Layout;
  readonly env: NodeJS.ProcessEnv;
  /** The Codex control connection; defaults to the resolved control socket. */
  readonly ports?: { readonly connect?: () => Promise<RpcClient> };
}

/** Whether Claude has the conversation's transcript; null when its projects cannot be read. */
export function claudeExists(env: NodeJS.ProcessEnv, conversation: string): boolean | null {
  const projects = claudeProjectsDir(env);
  return projects === null ? null : transcriptPath(projects, conversation) !== null;
}

/**
 * Whether a session runs: true or false, null when unknown because the Codex control socket does not
 * answer, or "assumed" for a Claude session without a wake server file whose conversation exists.
 */
export type RunState = boolean | null | "assumed";

/** A session that keeps what it took or was assigned: any but a stopped one. */
export function mayHold(state: RunState): boolean {
  return state !== false;
}

/**
 * A session messages are offered to and wakes go to: one known to run, or a Codex session whose
 * state is unknown. One only assumed to run is not.
 */
export function reachable(state: RunState): boolean {
  return state === true || state === null;
}

/**
 * The session a message for `addressee` is offered to and its wake goes to: the addressee when
 * reachable, else the longest-joined reachable one of `sessions`, else the addressee.
 */
export function offerTarget(
  sessions: readonly string[],
  state: (name: string) => RunState,
  addressee: string,
): string {
  return reachable(state(addressee))
    ? addressee
    : (sessions.find((name) => reachable(state(name))) ?? addressee);
}

function claudeRunning(context: RunningContext, session: SessionRecord): RunState {
  if (existsSync(wakeServerPath(context.layout, session.name))) {
    return wakeServerLive(context.layout, session.name);
  }
  return claudeExists(context.env, session.conversation) === true ? "assumed" : false;
}

/** One control connection, or null when the socket does not answer. */
export async function codexClient(context: RunningContext): Promise<RpcClient | null> {
  try {
    if (context.ports?.connect !== undefined) {
      return await context.ports.connect();
    }
    const { path } = resolveCodexControlSocket({ env: context.env });
    if (!statSync(path).isSocket()) {
      return null;
    }
    return await connectControl(performance.now() + PROBE_MS, path);
  } catch {
    return null;
  }
}

/** The loaded Codex threads, or null when the socket does not answer or cannot tell. */
async function loaded(client: RpcClient | null): Promise<Set<string> | null> {
  try {
    return client === null ? null : await loadedThreads(client);
  } catch {
    return null;
  }
}

/**
 * Whether each session runs, by name, as output shows it: true, false, or null when unknown. A
 * session assumed to run runs.
 */
export async function runningSessions(
  context: RunningContext,
  sessions: readonly SessionRecord[],
  client?: RpcClient | null,
): Promise<Map<string, boolean | null>> {
  const states = await sessionStates(context, sessions, client);
  return new Map([...states].map(([name, state]) => [name, state === "assumed" ? true : state]));
}

/**
 * Whether the session is known to run: its wake server's process lives, the Codex control socket
 * lists its thread as loaded, or its live marker exists. A session only assumed to run, or whose
 * state is unknown, is not.
 */
export async function knownRunning(
  context: RunningContext,
  session: SessionRecord,
): Promise<boolean> {
  return (await sessionStates(context, [session])).get(session.name) === true;
}

/**
 * The state of each session, by name. The socket is contacted only for a Codex session, through
 * `client` when given.
 */
export async function sessionStates(
  context: RunningContext,
  sessions: readonly SessionRecord[],
  client?: RpcClient | null,
): Promise<Map<string, RunState>> {
  const { layout } = context;
  let threads: Set<string> | null = null;
  if (sessions.some(({ harness }) => harness === "codex")) {
    const connection = client === undefined ? await codexClient(context) : client;
    threads = await loaded(connection);
    if (client === undefined) {
      connection?.close();
    }
  }
  return new Map(
    sessions.map((session): [string, RunState] => {
      switch (session.harness) {
        case "claude":
          return [session.name, claudeRunning(context, session)];
        case "mistral":
          return [
            session.name,
            mistralSessionView(layout, session.crew, session.conversation) !== null,
          ];
        default:
          return [session.name, threads === null ? null : threads.has(session.conversation)];
      }
    }),
  );
}
