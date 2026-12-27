// What `wake serve` (Claude) and `wake stream` (Pi) share: each finds its session again at every
// poll, so a rename, a reset or a later join applies, records its status, waits while another
// server of the session lives, and replaces itself with a newly installed CLI.
import { writeSync } from "node:fs";

import type { FrontendProcess } from "../../adapters/shared/process.ts";
import {
  CAN_REPLACE,
  inheritedState,
  replacementCheck,
  replaceProcess,
} from "../../adapters/shared/replacement.ts";
import { wakeFilePath, WakeWatcher } from "../../adapters/shared/wakeFile.ts";
import {
  readWakeServerStatus,
  wakeServerLive,
  writeWakeServerStatus,
} from "../../adapters/shared/wakeServer.ts";
import type { Io } from "../../core/cli/io.ts";
import { cliIdentity, SOURCE_DIGEST } from "../../core/cli/version.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import type { Registry, SessionRecord } from "../../registry/schema.ts";
import { readRegistry } from "../../registry/store.ts";
import { askWaitingSenders, type WaitingSession } from "./waiting.ts";

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

/** stdout carries only protocol lines. A synchronous write surfaces a closed channel at once. */
export function writeStdoutLine(line: string): void {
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

export interface SessionWatch {
  readonly wake: WakeWatcher;
  /** The session as last found. */
  readonly session: () => SessionRecord | undefined;
  /** Whether the MCP client completed the handshake with the server this one replaced. */
  readonly initialized: boolean;
  /**
   * Called on every timed poll that holds no partial input; may replace the process. `initialized`
   * is the MCP handshake's state, which a relay without one leaves out.
   */
  readonly replace?: (initialized?: boolean) => void;
  /** End a check that still runs, so the process can exit. */
  readonly close: () => void;
}

/** The sender of each message that waits for the session. */
export type AskWaiting = (session: WaitingSession) => Promise<readonly string[]>;

interface WatchOptions {
  /** The conversation the server was started for. */
  readonly launch: string;
  /** The session that has `conversation` now. */
  readonly find: (registry: Registry, conversation: string) => SessionRecord | undefined;
  /** The Pi process that started the server. */
  readonly frontend?: FrontendProcess;
  /** Milliseconds since the epoch, for `startedAt`; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Defaults to a child process of the CLI. */
  readonly waiting?: AskWaiting;
}

export function watchSession(io: Io, root: string, options: WatchOptions): SessionWatch {
  const inherited = inheritedState(io.env);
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
    const key = `${session.name}:${session.address}:${session.conversation}`;
    if (key === reported) {
      return;
    }
    startedAt ??= new Date(now()).toISOString();
    if (
      writeWakeServerStatus(layout, {
        address: session.address,
        argv: process.argv,
        conversation: session.conversation,
        distSha256: identity.distSha256,
        ...(options.frontend === undefined ? {} : { frontend: options.frontend }),
        pid: process.pid,
        ...(replaceable === null ? {} : { replaces: true as const }),
        schema: 4,
        session: session.name,
        startedAt,
        version: identity.version,
      })
    ) {
      reported = key;
    }
  };
  let current: SessionRecord | undefined;
  let known = inherited?.conversation ?? options.launch;
  const locate = (): string => {
    const layout = loadLayout(root);
    const session = options.find(readRegistry(layout), known);
    if (session === undefined) {
      // A removal deleted the status file; a later join writes it again.
      reported = undefined;
      throw new Error(`no session has the conversation ${known}`);
    }
    // A removal and a join, also between two polls, or a rename make a new session record with a new
    // wake file and status file: its first wake is seq 1. The first call, from the watcher's
    // constructor, has no earlier session.
    if (
      current !== undefined &&
      (current.name !== session.name || current.joinedAt !== session.joinedAt)
    ) {
      reported = undefined;
      watcher.restart();
    }
    current = session;
    known = session.conversation;
    // One server per session: while another process's server lives or its state is unknown, this
    // one waits.
    if (
      readWakeServerStatus(layout, session.name)?.pid !== process.pid &&
      wakeServerLive(layout, session.name) !== false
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
  // A replaced server's last announced seq applies only to the same session record's file: after a
  // removal and a join under the same name, or a state without the record, the start check runs.
  const seen =
    inherited?.session !== undefined &&
    inherited.session === current?.name &&
    inherited.joinedAt === current.joinedAt
      ? inherited.seen
      : undefined;
  const closing = new AbortController();
  const waiting =
    options.waiting ?? ((session) => askWaitingSenders(io, root, session, closing.signal));
  const watcher = new WakeWatcher(locate, seen ?? undefined, () => waiting(current!));
  return {
    close: () => closing.abort(),
    initialized: inherited?.initialized ?? false,
    ...(replaceable === null
      ? {}
      : {
          replace: (initialized = false) => {
            // The next program would not reap the child of a check.
            if (watcher.outstanding !== "checking" && replaceable()) {
              replaceProcess(io.env, {
                conversation: known,
                initialized,
                seen: watcher.seen ?? null,
                ...(current === undefined
                  ? {}
                  : { joinedAt: current.joinedAt, session: current.name }),
              });
            }
          },
        }),
    session: () => current,
    wake: watcher,
  };
}
