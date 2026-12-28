// Read-only facts per session, for `status` and for the commands that run sessions: whether its
// harness has its conversation, whether it runs and which items it has. It sends nothing. A session
// that does not run is not a problem.
import type { RpcClient } from "../adapters/codex/rpc.ts";
import { readConnection } from "../adapters/shared/connection.ts";
import { ControlSocketPathError, resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { connectionPath } from "../adapters/shared/wakeFile.ts";
import { vibeSessionView } from "../adapters/vibe/session.ts";
import { sessionArgs, sessionLabel } from "../core/address.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/validate.ts";
import type { Harness, Registry, SessionRecord } from "../registry/schema.ts";
import { sessionsAt } from "../registry/sessions.ts";
import { Store } from "../store/db.ts";
import {
  claudeExists,
  codexClient,
  type RunState,
  sessionStates,
  shownRunning,
} from "../store/sessions/running.ts";
import { sessionWork } from "../store/work-records/work.ts";

interface SessionProblem {
  readonly code: string;
  /** The session, or the path of the Codex control socket. */
  readonly subject: string;
  readonly message: string;
}

interface ReportedSession {
  readonly name: string;
  readonly address: string;
  readonly harness: Harness;
  readonly conversation: string;
  /** The harness has the conversation: a Claude transcript, a Codex thread. Null when unknown. */
  readonly exists: boolean | null;
  /** Whether the session runs; null when unknown. */
  readonly running: boolean | null;
  /** Codex only: whether the control socket answered. Null for the other harnesses. */
  readonly socket: boolean | null;
  readonly items: readonly string[];
  readonly lost: readonly { readonly item: string; readonly session: string }[];
}

async function codexExists(client: RpcClient, conversation: string): Promise<boolean | null> {
  try {
    const result = await client.call("thread/read", {
      includeTurns: false,
      threadId: conversation,
    });
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null;
    return thread?.id === conversation;
  } catch {
    return null;
  }
}

/** Whether the session's harness has its conversation; null when that cannot be read. */
async function conversationExists(
  env: NodeJS.ProcessEnv,
  layout: Layout,
  client: RpcClient | null,
  session: SessionRecord,
): Promise<boolean | null> {
  const { conversation, harness } = session;
  if (harness === "claude") {
    return claudeExists(env, conversation);
  }
  if (harness === "codex") {
    return client === null ? null : codexExists(client, conversation);
  }
  if (harness !== "vibe") {
    // Pi keeps a session's file only after its first turn, in a place Coordination Kit does not
    // read.
    return null;
  }
  if (session.hookedAt === undefined) {
    // A Vibe conversation exists once its start hook has run.
    return false;
  }
  return vibeSessionView(layout, session.address, conversation) === null ? null : true;
}

/** The Codex control socket's path, or a description of the setting when it is invalid. */
function socketPath(env: NodeJS.ProcessEnv): string {
  try {
    return resolveCodexControlSocket({ env }).path;
  } catch (error) {
    if (error instanceof ControlSocketPathError) {
      return `the ${error.source} Codex control socket path`;
    }
    throw error;
  }
}

interface CheckedSession {
  readonly record: SessionRecord;
  /** The harness has the conversation; null when unknown. */
  readonly exists: boolean | null;
  /** Codex only: whether the control socket answered. */
  readonly socket: boolean | null;
  readonly run: RunState;
}

/** What the harnesses say about some sessions. */
interface SessionChecks {
  readonly problems: readonly SessionProblem[];
  readonly warnings: readonly SessionProblem[];
  readonly sessions: readonly CheckedSession[];
}

/**
 * Check `sessions`: does the harness have the conversation, and does it run. The Codex control
 * socket is contacted only for a Codex session.
 */
export async function sessionChecks(
  env: NodeJS.ProcessEnv,
  layout: Layout,
  sessions: readonly SessionRecord[],
): Promise<SessionChecks> {
  const problems: SessionProblem[] = [];
  const warnings: SessionProblem[] = [];
  const context = { env, layout };
  const client = sessions.some(({ harness }) => harness === "codex")
    ? await codexClient(context)
    : undefined;
  const checked: CheckedSession[] = [];
  try {
    if (client === null) {
      const path = socketPath(env);
      problems.push({
        code: "codex-socket-unavailable",
        message: "the Codex control socket does not answer",
        subject: path,
      });
    }
    const running = await sessionStates(context, sessions, client ?? null);
    for (const session of sessions) {
      const { harness, name } = session;
      const subject = sessionLabel(session);
      // One serial call per session over the shared connection.
      // eslint-disable-next-line no-await-in-loop
      const exists = await conversationExists(env, layout, client ?? null, session);
      // A session recorded before its first launch has no conversation yet: a warning. Claude writes the
      // transcript of a running one, as after a `/clear`, only at its first turn.
      if (exists === false && running.get(name) !== true) {
        warnings.push({
          code: "conversation-missing",
          message: "its harness has no such conversation",
          subject,
        });
      } else if (
        exists === null &&
        (harness === "claude" || harness === "codex") &&
        client !== null
      ) {
        warnings.push({
          code: "conversation-unknown",
          message: "whether its harness has the conversation cannot be read",
          subject,
        });
      }
      if (readConnection(layout, name) === "invalid") {
        warnings.push({
          code: "connection-invalid",
          message:
            `${connectionPath(layout, name)} is broken, so whether the session runs is unknown. ` +
            "A running session writes it again at its next message. " +
            `If it does not run, run session start ${sessionArgs(session)}`,
          subject,
        });
      }
      checked.push({
        exists,
        record: session,
        run: running.get(name) ?? null,
        socket: harness === "codex" ? client != null : null,
      });
    }
  } finally {
    client?.close();
  }
  return { problems, sessions: checked, warnings };
}

/** Check every session of the roles `addresses`, with its work items. */
export async function sessionCheck(
  env: NodeJS.ProcessEnv,
  layout: Layout,
  registry: Registry,
  addresses: readonly string[],
): Promise<{ readonly sessions: readonly ReportedSession[] }> {
  const members = addresses.flatMap((address) => sessionsAt(registry, address));
  const { sessions } = await sessionChecks(env, layout, members);
  const store = Store.readLayout(layout);
  try {
    return {
      sessions: sessions.map(({ exists, record, run, socket }) => ({
        address: record.address,
        conversation: record.conversation,
        exists,
        harness: record.harness,
        ...(store === null ? { items: [], lost: [] } : sessionWork(store, record.name)),
        name: record.name,
        running: shownRunning(run),
        socket,
      })),
    };
  } finally {
    store?.close();
  }
}
