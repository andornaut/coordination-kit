// `session check [ADDRESS...]`: read-only facts per session, for operators and launchers. It needs
// no session and sends nothing: whether each session's harness has its conversation, whether the
// session runs and which items it has. A session that does not run is not a problem.
import type { RpcClient } from "../adapters/codex/rpc.ts";
import { ControlSocketPathError, resolveCodexControlSocket } from "../adapters/shared/endpoints.ts";
import { vibeSessionView } from "../adapters/vibe/session.ts";
import { parseAddress, resolveTargetList } from "../core/address.ts";
import { EXIT_INVALID, EXIT_OK, type Handler, print } from "../core/cli/io.ts";
import { roleAddresses } from "../core/configuration/config.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { isRecord } from "../core/validate.ts";
import type { Harness, Registry, SessionRecord } from "../registry/schema.ts";
import { sessionsAt } from "../registry/sessions.ts";
import { readRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import {
  claudeExists,
  codexClient,
  type RunState,
  sessionStates,
  shownRunning,
} from "../store/sessions/running.ts";
import { sessionWork } from "../store/work-records/work.ts";
import { fail, HARNESS_OPTIONS, harnessName, parseOptions, usage } from "./args.ts";
import { sessionCheckText } from "./sessionText.ts";

interface SessionProblem {
  readonly code: string;
  /** What `subject` names: a role, a session or the Codex control socket. */
  readonly kind: "role" | "session" | "socket";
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

export interface SessionCheck {
  readonly schema: 2;
  readonly ok: boolean;
  readonly revision: number;
  readonly problems: readonly SessionProblem[];
  readonly warnings: readonly SessionProblem[];
  readonly sessions: readonly ReportedSession[];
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
        kind: "socket",
        message: "the Codex control socket does not answer",
        subject: path,
      });
    }
    const running = await sessionStates(context, sessions, client ?? null);
    for (const session of sessions) {
      const { harness, name } = session;
      // One serial call per session over the shared connection.
      // eslint-disable-next-line no-await-in-loop
      const exists = await conversationExists(env, layout, client ?? null, session);
      // A session recorded before its first launch has no conversation yet: a warning.
      if (exists === false) {
        warnings.push({
          code: "conversation-missing",
          kind: "session",
          message: "its harness has no such conversation",
          subject: name,
        });
      } else if (
        exists === null &&
        (harness === "claude" || harness === "codex") &&
        client !== null
      ) {
        warnings.push({
          code: "conversation-unknown",
          kind: "session",
          message: "whether its harness has the conversation cannot be read",
          subject: name,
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

/**
 * Check every session of the selected roles, or of every role, on `harness` alone when given, with
 * its work items.
 */
export async function sessionCheck(
  env: NodeJS.ProcessEnv,
  layout: Layout,
  registry: Registry,
  addresses: readonly string[],
  harness?: Harness,
): Promise<SessionCheck> {
  const roles =
    addresses.length === 0
      ? roleAddresses(layout.config).sort()
      : resolveTargetList(layout.config.projects, addresses);
  const empty: SessionProblem[] = [];
  const members: SessionRecord[] = [];
  for (const address of roles) {
    const all = sessionsAt(registry, address);
    if (all.length === 0 && harness === undefined) {
      empty.push({
        code: "role-empty",
        kind: "role",
        message: "the role has no sessions",
        subject: address,
      });
    }
    members.push(...all.filter((session) => harness === undefined || session.harness === harness));
  }
  const { problems, sessions, warnings } = await sessionChecks(env, layout, members);
  const store = Store.readLayout(layout);
  try {
    return {
      ok: problems.length === 0,
      problems,
      revision: registry.revision,
      schema: 2,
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
      warnings: [...empty, ...warnings],
    };
  } finally {
    store?.close();
  }
}

/**
 * The `ADDRESS...` positionals and `--harness` of `session check`: a malformed one is a usage
 * error, reported before the workspace is read.
 */
function selection(args: readonly string[]): { addresses: string[]; harness?: Harness } {
  const { positionals, values } = parseOptions(HARNESS_OPTIONS, args, ["[ADDRESS...]"]);
  for (const address of positionals) {
    parseAddress(address);
  }
  return {
    addresses: positionals,
    ...(values.harness === undefined ? {} : { harness: harnessName(values.harness) }),
  };
}

/**
 * Exit 0 when nothing is a problem, else 1 after the report. An unknown project or role refuses
 * with `address-unknown`; a malformed address is usage.
 */
export const sessionCheckCommand: Handler = async (io, root, args) => {
  let selected: ReturnType<typeof selection>;
  try {
    selected = selection(args);
  } catch (error) {
    return usage(io, "session check", error);
  }
  let result: SessionCheck;
  try {
    const layout = loadLayout(root);
    result = await sessionCheck(
      io.env,
      layout,
      readRegistry(layout),
      selected.addresses,
      selected.harness,
    );
  } catch (error) {
    return fail(io, error, "session check");
  }
  print(io, result, sessionCheckText);
  return result.ok ? EXIT_OK : EXIT_INVALID;
};
