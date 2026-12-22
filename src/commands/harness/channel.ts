// `coordination-kit wake serve`: the stdio MCP server that a Claude session launches from the
// workspace's node_modules. It watches its session's wake file and emits one notification per seq
// increase. The session is the registered Claude session whose conversation, or /clear chain, holds
// the conversation the server last found it by: first the launching conversation
// (`CLAUDE_CODE_SESSION_ID`), which Claude keeps in a server's environment after /clear, then the
// session's conversation at each poll, so the server keeps its session after the launching
// conversation leaves the bounded chain, also through its self-replacement.
import { type LineWriter, serve } from "../../adapters/claude/channel.ts";
import { claudeProjectsDir } from "../../adapters/claude/lineage.ts";
import { command } from "../../core/cli/command.ts";
import type { Io } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { withWorkspaceWake } from "../../core/configuration/workspaceWake.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { clearedClaudeSession } from "../../store/context.ts";
import { sessionOf } from "../../store/sessions/identity.ts";
import { StoreError } from "../../store/types.ts";
import { duration, fail, parseOptions, Usage, usage } from "../args.ts";
import { SPECS } from "../spec.ts";
import { watchSession, writeStdoutLine } from "./watch.ts";

const DEFAULT_POLL_SECONDS = 5;

interface ChannelOptions {
  /** The MCP client's messages; defaults to stdin. */
  readonly input?: NodeJS.ReadableStream;
  /** Writes one protocol line; defaults to a synchronous write to stdout. */
  readonly write?: LineWriter;
  /** Milliseconds since the epoch, for `startedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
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
  let pollSeconds: number;
  try {
    const { values } = parseOptions(SPECS["wake serve"].options, args);
    pollSeconds = duration(values, "poll", DEFAULT_POLL_SECONDS * 1000) / 1000;
    if (pollSeconds <= 0) {
      throw new Usage("--poll must be a positive duration such as 5s");
    }
    const session = sessionOf(io.env);
    if (session?.harness !== "claude" || !isCanonicalUuid(session.conversation)) {
      throw new StoreError("session-required");
    }
    launch = session.conversation;
  } catch (error) {
    const spec = SPECS["wake serve"];
    return fail(io, error, (error) => usage(io, "wake serve", spec.options, error));
  }
  const { initialized, replace, wake } = watchSession(io, root, {
    // A conversation in a session's /clear chain is that session's, as the launch ID stays after
    // /clear.
    find: (registry, known) =>
      clearedClaudeSession(registry, claudeProjectsDir(io.env), known, true)?.session,
    launch,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return serve(
    {
      inbox: command(io.entry, root, "msg inbox"),
      initialized,
      pollMs: pollSeconds * 1000,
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
}
