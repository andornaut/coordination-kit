// Per-session wake files. `.coordination-kit/wake/NAME.json` holds
// `{"schema":2,"session":NAME,"seq":N,"count":C}` with a monotonic `seq`. A writer replaces it
// atomically; `wake next` announces each increase once, whichever conversation the session has. The
// file carries no payload: the session pulls its messages.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Clock } from "../../core/clock.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import {
  JsonSyntaxError,
  lstatIfExists,
  readJsonIfExists,
  writeJsonDurable,
} from "../../core/files/durable.ts";
import { withLock } from "../../core/files/lock.ts";
import { isRecord } from "../../core/validate.ts";
import { SESSION_NAME_PATTERN } from "../../registry/schema.ts";

interface Wake {
  readonly seq: number;
  readonly session: string;
  readonly count: number;
}

const KEYS = ["count", "schema", "seq", "session"];

function wakePath(layout: Layout, session: string, suffix: string): string {
  if (!SESSION_NAME_PATTERN.test(session)) {
    throw new Error("wake needs a session name");
  }
  return join(layout.varDir, "wake", `${session}${suffix}`);
}

/** The wake file of `session`: under the state directory. */
export function wakeFilePath(layout: Layout, session: string): string {
  return wakePath(layout, session, ".json");
}

/** The connection file of `session`, which connection.ts reads and writes. */
export function connectionPath(layout: Layout, session: string): string {
  return wakePath(layout, session, ".connection.json");
}

/** The lock that serialises writes of the wake file of `session`. */
function wakeLockPath(layout: Layout, session: string): string {
  return wakePath(layout, session, ".lock");
}

/** The wake files of `session`: its connection file, its wake file and that file's lock. */
export function sessionWakeFiles(layout: Layout, session: string): string[] {
  return [
    connectionPath(layout, session),
    wakeFilePath(layout, session),
    wakeLockPath(layout, session),
  ];
}

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/**
 * The wake at `path`; "absent" only for confirmed absence, "invalid" for a file that holds no wake
 * and "unreadable" for one that cannot be read.
 */
export function readWakeFile(path: string): Wake | "absent" | "invalid" | "unreadable" {
  let value: unknown;
  try {
    value = readJsonIfExists(path);
    if (value === undefined) {
      return lstatIfExists(path) === null ? "absent" : "unreadable";
    }
  } catch (error) {
    return error instanceof JsonSyntaxError ? "invalid" : "unreadable";
  }
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(",") !== KEYS.join(",") ||
    value.schema !== 2 ||
    !positive(value.seq) ||
    !positive(value.count) ||
    typeof value.session !== "string" ||
    !SESSION_NAME_PATTERN.test(value.session)
  ) {
    return "invalid";
  }
  return { count: value.count, seq: value.seq, session: value.session };
}

/**
 * Record a wake for `session`: replace its wake file atomically with the next `seq`, under a
 * per-session lock. Returns the new seq. Without a file that holds a wake it is above the time of
 * `clock`, and so above that of any earlier file, which a running client may have handled. A file
 * that cannot be read is refused.
 */
export function writeWakeFile(
  clock: Clock,
  layout: Layout,
  wake: { readonly session: string; readonly count: number },
): number {
  if (!positive(wake.count)) {
    throw new Error("wake needs a positive message count");
  }
  const path = wakeFilePath(layout, wake.session);
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  return withLock(wakeLockPath(layout, wake.session), () => {
    const current = readWakeFile(path);
    if (current === "unreadable") {
      throw new Error(`wake file is unreadable: ${path}`);
    }
    const last = typeof current === "string" ? clock().getTime() : current.seq;
    const seq = last + 1;
    writeJsonDurable(
      path,
      Object.fromEntries([
        ["schema", 2],
        ["session", wake.session],
        ["seq", seq],
        ["count", wake.count],
      ]),
    );
    return seq;
  });
}

/**
 * The notice of every wake, naming the senders of the waiting messages and `listCommand`, the exact
 * `msg list` command. A Codex claim records `textFormat`, `listCommand` and `senders`, and its queue add
 * sends these exact bytes.
 */
export const WAKE_TEXT_FORMAT = "action-v6";
const NOTICE_START = "Coordination Kit notice: ";
const NOTICE_RUN = "run `";
const NOTICE_END =
  "`, act on requests within your authority and ask the user only for their decisions.";

/** The senders a notice names; the rest are counted. */
const NAMED_SENDERS = 3;

/** Format the count and up to three unique senders, counting the rest; empty without any. */
function waitingText(senders: readonly string[]): string {
  if (senders.length === 0) {
    return "";
  }
  const unique = [...new Set(senders)];
  const named = unique.slice(0, NAMED_SENDERS);
  const others = unique.length - named.length;
  const names = others === 0 ? named : [...named, `${others} other${others === 1 ? "" : "s"}`];
  const last = names.pop()!;
  const list = names.length === 0 ? last : `${names.join(", ")} and ${last}`;
  return `${senders.length} message${senders.length === 1 ? "" : "s"} from ${list}. `;
}

/** The notice; `senders` holds the sender of each waiting message, or nothing when unknown. */
export function wakeText(listCommand: string, senders: readonly string[] = []): string {
  const waiting = waitingText(senders);
  const run = waiting === "" ? NOTICE_RUN : `R${NOTICE_RUN.slice(1)}`;
  return `${NOTICE_START}${waiting}${run}${listCommand}${NOTICE_END}`;
}

const NOTICE_WAITING = /^(?:[1-9][0-9]* messages? from [^`]+\. R|r)un `/u;

/** Whether `text` is a wake notice of the current format, whatever its command. */
export function isWakeText(text: unknown): boolean {
  if (typeof text !== "string" || !text.startsWith(NOTICE_START) || !text.endsWith(NOTICE_END)) {
    return false;
  }
  const notice = text.slice(NOTICE_START.length, -NOTICE_END.length);
  const start = NOTICE_WAITING.exec(notice);
  if (start === null) {
    return false;
  }
  const listCommand = notice.slice(start[0].length);
  return !listCommand.includes("`") && listCommand.endsWith(" msg list");
}
