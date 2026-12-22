// Per-session wake files. `.coordination-kit/wake/NAME.json` holds
// `{"schema":2,"session":NAME,"seq":N,"count":C}` with a monotonic `seq`. A writer replaces it
// atomically; the wake server of the session announces each increase once, whichever conversation
// the session has. A wake carries no payload: the session pulls its messages.
import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { Layout } from "../../core/configuration/layout.ts";
import { stateDirectory } from "../../core/configuration/stateDirectory.ts";
import { readJsonIfExists, writeJsonDurable } from "../../core/files/durable.ts";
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
  return join(stateDirectory(layout), "wake", `${session}${suffix}`);
}

/** The wake file of `session`: under the state directory. */
export function wakeFilePath(layout: Layout, session: string): string {
  return wakePath(layout, session, ".json");
}

/** The status file of the wake server of `session`. */
export function wakeServerPath(layout: Layout, session: string): string {
  return wakePath(layout, session, ".server.json");
}

/** The lock that serialises writes of the wake file of `session`. */
function wakeLockPath(layout: Layout, session: string): string {
  return wakePath(layout, session, ".lock");
}

/** The wake files of `session`: its wake server's status, its wake file and that file's lock. */
export function sessionWakeFiles(layout: Layout, session: string): string[] {
  return [
    wakeServerPath(layout, session),
    wakeFilePath(layout, session),
    wakeLockPath(layout, session),
  ];
}

function positive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** The wake at `path`; "absent" when there is no file, "invalid" when it is torn or malformed. */
export function readWakeFile(path: string): Wake | "absent" | "invalid" {
  let value: unknown;
  try {
    value = readJsonIfExists(path);
  } catch {
    return "invalid";
  }
  if (value === undefined) {
    return "absent";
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
 * per-session lock. Returns the new seq. A torn or malformed file is refused, because its seq is
 * unknown.
 */
export function writeWakeFile(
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
    if (current === "invalid") {
      throw new Error(`wake file is unreadable: ${path}`);
    }
    const seq = (current === "absent" ? 0 : current.seq) + 1;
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
 * The notice of every wake, naming `inbox`, the exact `msg inbox` command. A Codex claim records
 * `textFormat` and `inbox`, and its queue add sends these exact bytes.
 */
export const WAKE_TEXT_FORMAT = "action-v5";
const NOTICE_START = "Coordination Kit notice: run `";
const NOTICE_END =
  "`, act on requests within your authority and ask the user only for their decisions.";

export function wakeText(inbox: string): string {
  return `${NOTICE_START}${inbox}${NOTICE_END}`;
}

/** Whether `text` is a wake notice of the current format, whatever its command. */
export function isWakeText(text: unknown): boolean {
  if (typeof text !== "string" || !text.startsWith(NOTICE_START) || !text.endsWith(NOTICE_END)) {
    return false;
  }
  const inbox = text.slice(NOTICE_START.length, -NOTICE_END.length);
  return !inbox.includes("`") && inbox.endsWith(" msg inbox");
}

/**
 * Polls one wake file and yields each seq increase once, while messages wait for the session: a
 * session that read them on its own needs no wake. The poll that finds an increase asks `waiting`,
 * and a later poll announces it if they do; a failed check announces. Each start of a watch, the
 * first poll that finds the session or a `restart`, asks too, since messages may have come while no
 * channel was watching, and announces the file's current seq, or seq 0 when there is no file yet.
 * The seq is read before the check, so a later wake is checked again. Without `waiting` every
 * increase and a present wake are announced and an absent file counts as seq 0. Several increases
 * between polls coalesce into one; a torn, malformed or unlocatable file is skipped until a later
 * poll; a lower seq is never announced, and an absent file leaves the last seq seen.
 */
export class WakeWatcher {
  readonly #locate: () => string;
  readonly #waiting: (() => Promise<boolean>) | undefined;
  #seen: number | undefined;
  /** The start the watch is in; a check of an earlier start sets nothing. */
  #start = 0;
  /** The start whose check runs. */
  #checking: number | undefined;
  /** Whether messages waited at the last check and no wake was announced since. */
  #pending = false;

  /**
   * `seen` is the last seq a replaced server announced for the same session record. With
   * `waiting`, the file is read at once, so a wake written after the start is announced.
   */
  constructor(locate: () => string, seen?: number, waiting?: () => Promise<boolean>) {
    this.#locate = locate;
    this.#seen = seen;
    this.#waiting = waiting;
    if (waiting !== undefined) {
      this.poll(() => false);
    }
  }

  get seen(): number | undefined {
    return this.#seen;
  }

  /** Watch a new wake file of the session, which starts at seq 1, from a new start. */
  restart(): void {
    this.#start += 1;
    this.#pending = false;
    this.#seen = this.#waiting === undefined ? 0 : undefined;
  }

  poll(announce: (wake: Wake) => boolean = () => true): Wake | undefined {
    let path: string;
    let file: ReturnType<typeof readWakeFile>;
    try {
      path = this.#locate();
      file = readWakeFile(path);
    } catch {
      return undefined;
    }
    if (file === "invalid") {
      return undefined;
    }
    const wake = file === "absent" ? { count: 0, seq: 0, session: basename(path, ".json") } : file;
    if (this.#seen === undefined) {
      if (this.#waiting === undefined && file === "absent") {
        this.#seen = 0;
        return undefined;
      }
    } else if (wake.seq <= this.#seen) {
      return undefined;
    }
    if (this.#waiting !== undefined && !this.#pending) {
      this.#check(this.#waiting, wake.seq);
      return undefined;
    }
    if (!announce(wake)) {
      return undefined;
    }
    this.#pending = false;
    this.#seen = wake.seq;
    return wake;
  }

  #check(waiting: () => Promise<boolean>, seq: number): void {
    if (this.#checking === this.#start) {
      return;
    }
    const start = this.#start;
    this.#checking = start;
    void waiting()
      .catch(() => true)
      .then((pending) => {
        if (start === this.#start) {
          // One below the seq read: the next poll announces it, or a higher one written since.
          this.#seen = pending ? seq - 1 : seq;
          this.#pending = pending;
        }
        if (this.#checking === start) {
          this.#checking = undefined;
        }
      });
  }
}
