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

/** With `assume`, a Claude session without a wake server file runs while its conversation exists. */
function claudeRunning(context: RunningContext, session: SessionRecord, assume: boolean): boolean {
  if (existsSync(wakeServerPath(context.layout, session.name))) {
    return wakeServerLive(context.layout, session.name);
  }
  return assume && claudeExists(context.env, session.conversation) === true;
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
 * Whether each session runs, by name: true, false, or null when unknown because the Codex control
 * socket does not answer. The socket is contacted only for a Codex session, through `client` when
 * given.
 */
export async function runningSessions(
  context: RunningContext,
  sessions: readonly SessionRecord[],
  client?: RpcClient | null,
): Promise<Map<string, boolean | null>> {
  return sessionStates(context, sessions, client, true);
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
  return (await sessionStates(context, [session], undefined, false)).get(session.name) === true;
}

async function sessionStates(
  context: RunningContext,
  sessions: readonly SessionRecord[],
  client: RpcClient | null | undefined,
  assume: boolean,
): Promise<Map<string, boolean | null>> {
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
    sessions.map((session): [string, boolean | null] => {
      switch (session.harness) {
        case "claude":
          return [session.name, claudeRunning(context, session, assume)];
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
