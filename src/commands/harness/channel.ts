// `coordination-kit wake serve`: the stdio MCP server that a Claude session launches from the
// workspace's node_modules. It watches its session's wake file and emits one notification per seq
// increase. The session is the registered Claude session whose conversation, or /clear chain, holds
// the conversation the server last found it by: first the launching conversation
// (`CLAUDE_CODE_SESSION_ID`), which Claude keeps in a server's environment after /clear, then the
// session's conversation at each poll, so the server keeps its session after the launching
// conversation leaves the bounded chain, also through its self-replacement. With `--hold-in DIR` no
// wake goes out while the Claude process, its parent, works in DIR. Once the user archives the
// session in the Claude app, the server has a detached `session stop` end it.
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

import { claudeArchived } from "../../adapters/claude/archive.ts";
import { type LineWriter, serve } from "../../adapters/claude/channel.ts";
import { claudeProjectsDir } from "../../adapters/claude/lineage.ts";
import { parentDirectory } from "../../adapters/shared/process.ts";
import { command } from "../../core/cli/command.ts";
import type { Io } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { withWorkspaceWake } from "../../core/configuration/workspaceWake.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { scheduleStop } from "../../launch/index.ts";
import { clearedClaudeSession } from "../../store/context.ts";
import { sessionOf } from "../../store/sessions/identity.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { fail, parseOptions, wellFormed } from "../args.ts";
import { coordinationOf } from "../launch/coordination.ts";
import { SPECS } from "../spec.ts";
import { type AskWaiting, watchSession, writeStdoutLine } from "./watch.ts";

const POLL_MS = 5000;
/** How long after a stop was scheduled the next one is: it waits 10 minutes for a busy session. */
const STOP_AGAIN_MS = 11 * 60_000;

interface ChannelOptions {
  /** The MCP client's messages; defaults to stdin. */
  readonly input?: NodeJS.ReadableStream;
  /** Writes one protocol line; defaults to a synchronous write to stdout. */
  readonly write?: LineWriter;
  /** Milliseconds since the epoch, for `startedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Milliseconds between polls of the wake file; defaults to five seconds. */
  readonly pollMs?: number;
  /** The parent's working directory, or null when unknown; defaults to reading `/proc`. */
  readonly parentDirectory?: () => string | null;
  /** The senders of the waiting messages; defaults to a child process of the CLI. */
  readonly waiting?: AskWaiting;
  /** Stops the session NAME once it is idle; defaults to a detached `session stop`. */
  readonly stop?: (name: string) => void;
}

/** Whether `directory` is one of `holds`, which need not exist. */
function isOneOf(holds: readonly string[], directory: string): boolean {
  return holds.some((hold) => {
    try {
      return realpathSync(hold) === directory;
    } catch {
      return hold === directory;
    }
  });
}

/**
 * The `wake serve` handler; serves until its input ends. A process without a Claude session is
 * refused with `session-required`.
 */
export async function wakeServe(
  io: Io,
  root: string,
  args: string[],
  options: ChannelOptions = {},
): Promise<number> {
  const input = options.input ?? process.stdin;
  const write = options.write ?? writeStdoutLine;
  let launch: string;
  let holds: readonly string[];
  try {
    const { values } = parseOptions(SPECS["wake serve"].options, args);
    holds = (values["hold-in"] ?? []).map((path) =>
      wellFormed("--hold-in", path, isAbsolute, "an absolute path"),
    );
    const session = sessionOf(io.env);
    if (session?.harness !== "claude" || !isCanonicalUuid(session.conversation)) {
      throw new ReasonedStoreError(
        "session-required",
        "wake serve runs only as the wake server a Claude Code session starts, not from a plain shell",
      );
    }
    launch = session.conversation;
  } catch (error) {
    return fail(io, error, "wake serve");
  }
  const directory = options.parentDirectory ?? parentDirectory();
  const held = () => {
    const at = directory();
    return at === null || isOneOf(holds, at);
  };
  const { close, initialized, replace, session, wake } = watchSession(io, root, {
    // A conversation in a session's /clear chain is that session's, as the launch ID stays after
    // /clear.
    find: (registry, known) =>
      clearedClaudeSession(registry, claudeProjectsDir(io.env), known, true)?.session,
    launch,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.waiting === undefined ? {} : { waiting: options.waiting }),
  });
  const now = options.now ?? Date.now;
  const stop =
    options.stop ??
    ((name: string) => {
      const entry = io.entry === undefined ? {} : { entry: io.entry };
      scheduleStop({ ...entry, coordination: coordinationOf(io, root), env: io.env }, root, name);
    });
  let stopAfter = 0;
  const stopArchived = () => {
    const served = session();
    if (served === undefined || now() < stopAfter) {
      return;
    }
    try {
      if (claudeArchived(io.env, loadLayout(root).varDir, served.conversation)) {
        stopAfter = now() + STOP_AGAIN_MS;
        stop(served.name);
      }
    } catch {
      // Stopping never ends the server; a later poll tries again.
    }
  };
  const code = await serve(
    {
      ...(holds.length === 0 ? {} : { held }),
      initialized,
      listCommand: command(io.entry, root, "msg list"),
      onPoll: stopArchived,
      pollMs: options.pollMs ?? POLL_MS,
      publishWake: (publish) =>
        withWorkspaceWake(loadLayout(root), () => {
          publish();
          return true;
        }) === true,
      ...(replace === undefined ? {} : { replace }),
      wake,
    },
    input,
    write,
  );
  close();
  return code;
}
