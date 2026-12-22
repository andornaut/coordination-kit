// `coordination-kit wake serve`: the stdio MCP server that a Claude session launches from the
// workspace's node_modules. It watches its session's wake file and emits one notification per seq
// increase. The session is the registered Claude session whose conversation, or /clear chain, holds
// the conversation the server last found it by: first the launching conversation
// (`CLAUDE_CODE_SESSION_ID`), which Claude keeps in a server's environment after /clear, then the
// session's conversation at each poll, so the server keeps its session after the launching
// conversation leaves the bounded chain, also through its self-replacement.
import { writeSync } from "node:fs";

import { type LineWriter, serve } from "../../adapters/claude/channel.ts";
import { claudeProjectsDir, clearChain } from "../../adapters/claude/lineage.ts";
import {
  CAN_REPLACE,
  inheritedState,
  replacementCheck,
  replaceProcess,
} from "../../adapters/claude/replacement.ts";
import { wakeFilePath, WakeWatcher } from "../../adapters/claude/wakeFile.ts";
import {
  readWakeServerStatus,
  wakeServerLive,
  writeWakeServerStatus,
} from "../../adapters/claude/wakeServer.ts";
import { command } from "../../core/cli/command.ts";
import type { Io } from "../../core/cli/io.ts";
import { cliIdentity, SOURCE_DIGEST } from "../../core/cli/version.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { withWorkspaceWake } from "../../core/configuration/workspaceWake.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { LINEAGE_DEPTH, type Registry, type SessionRecord } from "../../registry/schema.ts";
import { readRegistry } from "../../registry/store.ts";
import { sessionOf } from "../../store/sessions/identity.ts";
import { StoreError } from "../../store/types.ts";
import { duration, fail, parseOptions, Usage, usage } from "../args.ts";
import { SPECS } from "../spec.ts";

const DEFAULT_POLL_SECONDS = 5;

/**
 * The Claude session whose conversation or /clear chain holds `known`, else the one the transcripts
 * prove `known` was cleared from, before the first command recorded it.
 */
function knownSession(
  registry: Registry,
  projects: string | null,
  known: string,
): SessionRecord | undefined {
  const find = (id: string) =>
    registry.sessions.find(
      (session) =>
        session.harness === "claude" &&
        (session.conversation === id || session.clearedFrom?.includes(id) === true),
    );
  const chain =
    find(known) !== undefined || projects === null
      ? null
      : clearChain(projects, known, (id) => find(id) !== undefined, LINEAGE_DEPTH);
  return chain === null ? find(known) : find(chain[0]!);
}

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

/** stdout carries only protocol lines. A synchronous write surfaces a closed channel at once. */
function writeStdoutLine(line: string): void {
  const bytes = Buffer.from(line, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += writeSync(1, bytes, offset);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") {
        throw error;
      }
      Atomics.wait(PAUSE, 0, 0, 10);
    }
  }
}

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
  const inherited = inheritedState(io.env);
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
  // Read before serving: a later install would put its digest under this process's name.
  const identity = cliIdentity(io.entry);
  const entry = process.argv[1];
  const replaceable =
    CAN_REPLACE && entry !== undefined && identity.distSha256 !== SOURCE_DIGEST
      ? replacementCheck(entry, identity.distSha256)
      : null;
  const now = options.now ?? Date.now;
  let startedAt: string | undefined;
  // The status names the session's conversation as last read; a failure never stops the server.
  let reported: string | undefined;
  const report = (layout: Layout, session: SessionRecord): void => {
    const key = `${session.name}:${session.crew}:${session.conversation}`;
    if (key === reported) {
      return;
    }
    startedAt ??= new Date(now()).toISOString();
    if (
      writeWakeServerStatus(layout, {
        argv: process.argv,
        conversation: session.conversation,
        crew: session.crew,
        distSha256: identity.distSha256,
        pid: process.pid,
        ...(replaceable === null ? {} : { replaces: true as const }),
        schema: 3,
        session: session.name,
        startedAt,
        version: identity.version,
      })
    ) {
      reported = key;
    }
  };
  // The session is found again at every poll, so a rename, a /clear or a later join applies.
  let name: string | undefined;
  let known = inherited?.conversation ?? launch;
  const locate = (): string => {
    const layout = loadLayout(root);
    const session = knownSession(readRegistry(layout), claudeProjectsDir(io.env), known);
    if (session === undefined) {
      throw new Error(`no Claude session has the conversation ${known}`);
    }
    name = session.name;
    known = session.conversation;
    // One server per session: while another process's server lives, this one waits.
    if (
      readWakeServerStatus(layout, session.name)?.pid !== process.pid &&
      wakeServerLive(layout, session.name)
    ) {
      reported = undefined;
      throw new Error(`another wake server serves ${session.name}`);
    }
    report(layout, session);
    return wakeFilePath(layout, session.name);
  };
  try {
    locate();
  } catch {
    // The session may not be recorded yet; each poll tries again.
  }
  // A replaced server's last announced seq applies only to the same session's file.
  const seen =
    inherited?.session !== undefined && inherited.session === name ? inherited.seen : undefined;
  const wake = new WakeWatcher(locate, seen ?? undefined);
  return serve(
    {
      inbox: command(io.entry, root, "msg inbox"),
      initialized: inherited?.initialized ?? false,
      pollMs: pollSeconds * 1000,
      publishWake: (publish) =>
        withWorkspaceWake(loadLayout(root), () => {
          publish();
          return true;
        }) === true,
      ...(replaceable === null
        ? {}
        : {
            replace: (initialized: boolean) => {
              if (replaceable()) {
                replaceProcess(io.env, {
                  conversation: known,
                  initialized,
                  seen: wake.seen ?? null,
                  ...(name === undefined ? {} : { session: name }),
                });
              }
            },
          }),
      wake,
    },
    input,
    write,
  );
}
