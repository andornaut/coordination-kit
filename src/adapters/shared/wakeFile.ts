// Per-session wake files. `.coordination-kit/wake/NAME.json` holds
// `{"schema":2,"session":NAME,"seq":N,"count":C}` with a monotonic `seq`. A writer replaces it
// atomically; the wake server of the session announces each increase once, whichever conversation
// the session has. The file carries no payload: the session pulls its messages.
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
 * The notice of every wake, naming the senders of the waiting messages and `inbox`, the exact
 * `msg inbox` command. A Codex claim records `textFormat`, `inbox` and `senders`, and its queue add
 * sends these exact bytes.
 */
export const WAKE_TEXT_FORMAT = "action-v6";
const NOTICE_START = "Coordination Kit notice: ";
const NOTICE_RUN = "run `";
const NOTICE_END =
  "`, act on requests within your authority and ask the user only for their decisions.";

/** The senders a notice names; the rest are counted. */
const NAMED_SENDERS = 3;

/** `2 messages from A and B. `, from one sender per waiting message; empty without any. */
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
export function wakeText(inbox: string, senders: readonly string[] = []): string {
  const waiting = waitingText(senders);
  const run = waiting === "" ? NOTICE_RUN : `R${NOTICE_RUN.slice(1)}`;
  return `${NOTICE_START}${waiting}${run}${inbox}${NOTICE_END}`;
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
  const inbox = notice.slice(start[0].length);
  return !inbox.includes("`") && inbox.endsWith(" msg inbox");
}

/**
 * Polls one wake file and yields each seq increase once, while messages wait for the session: a
 * session that read them on its own needs no wake. The poll that finds an increase asks `waiting`
 * for their senders, and a later poll announces it if there are any; a failed check announces. Each
 * start of a watch, the first poll that finds the session or a `restart`, asks too, since messages
 * may have come while no channel was watching, and announces the file's current seq, or seq 0 when
 * there is no file yet. The seq is read before the check, so a later wake is checked again. Without
 * `waiting` every increase and a present wake are announced and an absent file counts as seq 0. Several increases
 * between polls coalesce into one; a torn, malformed or unlocatable file is skipped until a later
 * poll; a lower seq is never announced, and an absent file leaves the last seq seen.
 */
export class WakeWatcher {
  readonly #locate: () => string;
  readonly #waiting: (() => Promise<readonly string[]>) | undefined;
  #seen: number | undefined;
  /** The start the watch is in; a check of an earlier start sets nothing. */
  #start = 0;
  /** The start whose check runs. */
  #checking: number | undefined;
  /**
   * The seq of the last check and the senders of the messages that waited, none after a failed one;
   * undefined when no message waited or a wake was announced since.
   */
  #pending: { readonly senders: readonly string[]; readonly seq: number } | undefined;

  /**
   * `seen` is the last seq a replaced server announced for the same session record. With
   * `waiting`, the file is read at once, so a wake written after the start is announced.
   */
  constructor(locate: () => string, seen?: number, waiting?: () => Promise<readonly string[]>) {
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
    this.#pending = undefined;
    this.#seen = this.#waiting === undefined ? 0 : undefined;
  }

  /** `announce` gets the wake and the sender of each waiting message. */
  poll(
    announce: (wake: Wake, senders: readonly string[]) => boolean = () => true,
  ): Wake | undefined {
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
    if (this.#waiting !== undefined && this.#pending?.seq !== wake.seq) {
      this.#check(this.#waiting, wake.seq);
      return undefined;
    }
    if (!announce(wake, this.#pending?.senders ?? [])) {
      return undefined;
    }
    this.#pending = undefined;
    this.#seen = wake.seq;
    return wake;
  }

  #check(waiting: () => Promise<readonly string[]>, seq: number): void {
    if (this.#checking === this.#start) {
      return;
    }
    const start = this.#start;
    this.#checking = start;
    void waiting()
      .then(
        (senders) => (senders.length === 0 ? undefined : senders),
        () => [],
      )
      .then((pending) => {
        if (start === this.#start) {
          // One below the seq read: the next poll announces it, or checks a higher one written since.
          this.#seen = pending === undefined ? seq : seq - 1;
          this.#pending = pending === undefined ? undefined : { senders: pending, seq };
        }
        if (this.#checking === start) {
          this.#checking = undefined;
        }
      });
  }
}
