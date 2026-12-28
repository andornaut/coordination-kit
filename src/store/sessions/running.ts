// Whether a session runs: the process that holds its connection to the wake service lives (Claude, Pi
// and Pi Roam), the Codex control socket lists its thread as loaded (Codex), or its live marker exists
// (Vibe). A Claude session that never connected runs while its conversation exists, and one that the
// user archived in the Claude app counts as stopped, although its process goes on until it is stopped.
// A Codex or Pi Roam session that `session stop` ended counts as stopped until it starts or joins again.
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { claudeArchived } from "../../adapters/claude/archive.ts";
import { claudeProjectsDir, transcriptPath } from "../../adapters/claude/lineage.ts";
import { loadedThreads } from "../../adapters/codex/rebind.ts";
import { connectControl, type RpcClient } from "../../adapters/codex/rpc.ts";
import { connectionLive, readConnection } from "../../adapters/shared/connection.ts";
import { resolveCodexControlSocket } from "../../adapters/shared/endpoints.ts";
import { lastAct } from "../../adapters/shared/kitAct.ts";
import { connectionPath } from "../../adapters/shared/wakeFile.ts";
import { vibeSessionView } from "../../adapters/vibe/session.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import type { Registry, SessionRecord } from "../../registry/schema.ts";

/** How long the Codex control socket has to answer. */
const PROBE_MS = 5000;

export interface RunningContext {
  readonly layout: Layout;
  readonly env: NodeJS.ProcessEnv;
  /** The Codex control connection; defaults to the resolved control socket. */
  readonly ports?: { readonly connect?: () => Promise<RpcClient> };
}

/**
 * Whether Claude has the conversation's transcript; null when its projects cannot be read. A
 * projects directory that does not exist holds no transcript.
 */
export function claudeExists(env: NodeJS.ProcessEnv, conversation: string): boolean | null {
  const projects = claudeProjectsDir(env);
  if (projects === null) {
    return null;
  }
  try {
    accessSync(projects, constants.R_OK | constants.X_OK);
    return transcriptPath(projects, conversation) !== null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/**
 * Whether a session runs: true or false, null when unknown because the Codex control socket does
 * not answer or a connection file cannot be read, or "assumed" for a Claude
 * session without a connection file whose conversation exists or cannot be looked up.
 */
export type RunState = boolean | null | "assumed";

/** A session that keeps what it took or was assigned: any but a stopped one. */
export function mayHold(state: RunState): boolean {
  return state !== false;
}

/**
 * A session messages are offered to and wakes go to: one known to run or whose state is unknown.
 * One only assumed to run is not.
 */
export function reachable(state: RunState): boolean {
  return state === true || state === null;
}

/** A session another may not remove: one known to run, not only assumed to. */
export function knownToRun(state: RunState): boolean {
  return state === true;
}

/** Whether output shows the session running: true, false, or null when unknown. */
export function shownRunning(state: RunState): boolean | null {
  return state === "assumed" ? true : state;
}

/**
 * The session a message for `addressee` is offered to and its wake goes to: the addressee when
 * reachable, else the first reachable one of `sessions`, else the addressee.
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
  if (claudeArchived(context.env, context.layout.varDir, session.conversation)) {
    return false;
  }
  const state = connectionLive(context.layout, session.name);
  if (state !== false || readConnection(context.layout, session.name) !== "absent") {
    return state;
  }
  // Without a connection file, transcripts that cannot be read prove nothing, so the session is not
  // taken as stopped.
  return claudeExists(context.env, session.conversation) === false ? false : "assumed";
}

/**
 * Whether `session stop` ended the session and nothing shows it running since. The Pi Roam server
 * holds the connection of an archived session for some seconds; a later connection is that of a session
 * which the user restored there.
 */
function stoppedByKit({ layout }: RunningContext, session: SessionRecord): boolean {
  const last = lastAct(join(layout.varDir, "launch"), session);
  if (last?.act !== "stopped") {
    return false;
  }
  const connected =
    session.harness === "pi-roam"
      ? statSync(connectionPath(layout, session.name), { throwIfNoEntry: false })
      : undefined;
  return (connected?.mtimeMs ?? 0) <= last.at;
}

/** A control connection within `ms`; `ports.connect` replaces the resolved control socket. */
export function connectCodex(
  context: Pick<RunningContext, "env" | "ports">,
  ms: number,
): Promise<RpcClient> {
  return (
    context.ports?.connect?.() ??
    connectControl(performance.now() + ms, resolveCodexControlSocket({ env: context.env }).path)
  );
}

/** One control connection, or null when the socket is missing or does not answer. */
export async function codexClient(context: RunningContext): Promise<RpcClient | null> {
  try {
    if (
      context.ports?.connect === undefined &&
      !statSync(resolveCodexControlSocket({ env: context.env }).path).isSocket()
    ) {
      return null;
    }
    return await connectCodex(context, PROBE_MS);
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
      if (stoppedByKit(context, session)) {
        return [session.name, false];
      }
      switch (session.harness) {
        case "claude":
          return [session.name, claudeRunning(context, session)];
        case "pi":
        case "pi-roam":
          return [session.name, connectionLive(layout, session.name)];
        case "vibe":
          return [
            session.name,
            vibeSessionView(layout, session.address, session.conversation) !== null,
          ];
        default:
          return [session.name, threads === null ? null : threads.has(session.conversation)];
      }
    }),
  );
}

/** The state of each named session; a name no session of `registry` has does not run. */
export async function namedStates(
  context: RunningContext,
  registry: Registry,
  names: readonly string[],
): Promise<(name: string) => RunState> {
  const sessions = registry.sessions.filter(({ name }) => names.includes(name));
  const states = sessions.length === 0 ? new Map() : await sessionStates(context, sessions);
  return (name) => (states.has(name) ? states.get(name)! : false);
}
