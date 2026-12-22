// `coordination-kit wake serve`: the stdio MCP server that the recipient Claude session launches
// from the workspace's node_modules. It watches its role's wake file and emits one notification
// per seq increase. The role is the one bound to the launching session's conversation
// (`CLAUDE_CODE_SESSION_ID`), or to the conversation its /clear lineage reaches. The wake file and
// the channel status file are keyed by role, so the channel keeps serving the role after a
// rebind after /clear.
import { writeSync } from "node:fs";

import { type LineWriter, serve } from "../../adapters/claude/channel.ts";
import { writeChannelStatus } from "../../adapters/claude/channelStatus.ts";
import { claudeProjectsDir, clearSuccessor } from "../../adapters/claude/lineage.ts";
import {
  CAN_REPLACE,
  inheritedState,
  replacementCheck,
  replaceProcess,
} from "../../adapters/claude/replacement.ts";
import { wakeFilePath, WakeWatcher } from "../../adapters/claude/wakeFile.ts";
import type { Io } from "../../core/cli/io.ts";
import { cliIdentity, SOURCE_DIGEST } from "../../core/cli/version.ts";
import { type Layout, loadLayout, roleKeys } from "../../core/configuration/layout.ts";
import { withWorkspaceWake } from "../../core/configuration/workspaceWake.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { resolveConversation, resolveHarness } from "../../registry/resolve.ts";
import { LINEAGE_DEPTH, type Registry } from "../../registry/schema.ts";
import { readRegistry } from "../../registry/store.ts";
import { sessionOf } from "../../store/sessions/identity.ts";
import { StoreError } from "../../store/types.ts";
import { duration, fail, parseOptions, Usage, usage } from "../args.ts";
import { SPECS } from "../spec.ts";

const DEFAULT_POLL_SECONDS = 5;

interface ChannelBinding {
  readonly conversation: string;
  readonly role: string;
}

/** The one role whose effective Claude conversation is `conversation`, else null. */
function boundConversation(registry: Registry, conversation: string): ChannelBinding | null {
  const roles = Object.keys(registry.roles).filter(
    (role) =>
      resolveHarness(registry, role) === "claude" &&
      resolveConversation(registry, role) === conversation,
  );
  return roles.length === 1 ? { conversation, role: roles[0]! } : null;
}

/** While unresolved, the transcript lineage is scanned at most this often. */
const LINEAGE_SCAN_MS = 60_000;
/** Once resolved, the role's binding is compared with the status file at most this often. */
const STATUS_CHECK_MS = 60_000;

/**
 * The role bound to `conversation`, or to the conversation its /clear lineage leads to. Claude
 * keeps a channel's launch argv for the session, so a reconnect after a rotation still names the
 * old ID. Each step needs exactly one cleared successor in any project directory; none or
 * several stops the walk.
 */
function lineageBinding(
  registry: Registry,
  projectsDir: string | null,
  conversation: string,
): ChannelBinding | null {
  if (projectsDir === null) {
    return null;
  }
  let current = conversation;
  for (let step = 0; step < LINEAGE_DEPTH; step++) {
    const next = clearSuccessor(projectsDir, current);
    if (next === null) {
      return null;
    }
    const binding = boundConversation(registry, next);
    if (binding !== null) {
      return binding;
    }
    current = next;
  }
  return null;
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
  /** Claude's transcript directory; defaults to `claudeProjectsDir` of the environment. */
  readonly projectsDir?: string | null;
  /**
   * Milliseconds since the epoch, for the lineage scan, the status refresh and `startedAt`;
   * defaults to `Date.now`.
   */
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
  let conversation: string;
  let role: string | undefined;
  let proven: string | null = null;
  let pollSeconds: number;
  try {
    const { values } = parseOptions(SPECS["wake serve"].options, args);
    pollSeconds = duration(values, "poll", DEFAULT_POLL_SECONDS * 1000) / 1000;
    if (pollSeconds <= 0) {
      throw new Usage("--poll must be a positive duration such as 5s");
    }
    const session = sessionOf(io.env);
    if (session?.harness !== "claude" || !isCanonicalUuid(session.nativeId)) {
      throw new StoreError("session-required");
    }
    conversation = inherited?.conversation ?? session.nativeId;
  } catch (error) {
    const spec = SPECS["wake serve"];
    return fail(io, error, (error) => usage(io, "wake serve", spec.options, error));
  }
  const projectsDir =
    options.projectsDir === undefined ? claudeProjectsDir(io.env) : options.projectsDir;
  // Read before serving: a later install would put its digest under this process's name.
  const identity = cliIdentity(io.entry);
  const entry = process.argv[1];
  const replaceable =
    CAN_REPLACE && entry !== undefined && identity.distSha256 !== SOURCE_DIGEST
      ? replacementCheck(entry, identity.distSha256)
      : null;
  // Report the last proven binding. A registry replacement alone proves nothing about this
  // running channel. Status is diagnostic, so a failure never stops the channel.
  let reported: string | undefined;
  let checked: number | undefined;
  let startedAt: string | undefined;
  const report = (layout: Layout, known: string, at: number): void => {
    if (proven === null || (checked !== undefined && at - checked < STATUS_CHECK_MS)) {
      return;
    }
    checked = at;
    try {
      const registry = readRegistry(layout);
      if (
        resolveHarness(registry, known) === "claude" &&
        resolveConversation(registry, known) !== proven
      ) {
        const successor = lineageBinding(registry, projectsDir, proven);
        if (successor?.role === known) {
          proven = successor.conversation;
        }
      }
      if (proven === reported) {
        return;
      }
      startedAt ??= new Date(at).toISOString();
      if (
        writeChannelStatus(layout, {
          argv: process.argv,
          conversation: proven,
          distSha256: identity.distSha256,
          pid: process.pid,
          ...(replaceable === null ? {} : { replaces: true as const }),
          role: known,
          schema: 2,
          startedAt,
          version: identity.version,
        })
      ) {
        reported = proven;
      }
    } catch {
      // The channel serves without its status file.
    }
  };
  // The session's conversation names the role by its binding, else by the binding its /clear
  // lineage reaches, at start or at a later poll that finds one; the role then stays fixed while
  // its binding rotates.
  const now = options.now ?? Date.now;
  let scanned: number | undefined;
  const locate = (): string => {
    const layout = loadLayout(root);
    const at = now();
    // A role renamed while the channel serves it is found again under its new name.
    if (role !== undefined && !roleKeys(layout.config).includes(role)) {
      role = undefined;
    }
    if (role === undefined) {
      const registry = readRegistry(layout);
      let found = boundConversation(registry, conversation);
      if (found === null && (scanned === undefined || at - scanned >= LINEAGE_SCAN_MS)) {
        scanned = at;
        found = lineageBinding(registry, projectsDir, conversation);
      }
      if (found === null) {
        throw new Error(`no single claude role is bound to ${conversation}`);
      }
      role = found.role;
      proven = found.conversation;
    }
    report(layout, role, at);
    return wakeFilePath(layout, role);
  };
  try {
    locate();
  } catch {
    // The registry may not bind the conversation yet; each poll tries again.
  }
  const wake = new WakeWatcher(locate, inherited?.seen ?? undefined);
  return serve(
    {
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
                  conversation: proven,
                  initialized,
                  seen: wake.seen ?? null,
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
