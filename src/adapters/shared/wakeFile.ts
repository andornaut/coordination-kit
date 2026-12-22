// Per-session wake files. `.coordination-kit/wake/NAME.json` holds
// `{"schema":2,"session":NAME,"seq":N,"count":C}` with a monotonic `seq`. A writer replaces it
// atomically; the wake server of the session announces each increase once, whichever conversation
// the session has. A wake carries no payload: the session pulls its messages.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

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
 * `textFormat` and `inbox`, and its receipt binds these exact bytes.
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
 * Polls one wake file and yields each seq increase once. A wake present when the channel starts
 * is announced only when `waiting` finds messages still waiting for the session, since it may have
 * been written while no channel was watching; otherwise it counts as seen. The seq is read at the
 * start, or at the first poll that can read it, before that check, so a later wake is announced.
 * Until the check ends nothing is announced; a failed check announces. An absent file counts as
 * seq 0. Several increases between polls coalesce into one; a torn, malformed or unlocatable file
 * is skipped until a later poll; a lower seq is never announced.
 */
export class WakeWatcher {
  readonly #locate: () => string;
  readonly #waiting: (() => Promise<boolean>) | undefined;
  #seen: number | undefined;
  #checking = false;

  /**
   * `seen` is the last seq a replaced server announced. With `waiting`, the file is read at once,
   * so a wake written after the start is announced.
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

  /** Watch a new wake file of the session, which starts at seq 1: every seq of it is new. */
  restart(): void {
    this.#seen = 0;
  }

  poll(announce: (wake: Wake) => boolean = () => true): Wake | undefined {
    let wake: ReturnType<typeof readWakeFile>;
    try {
      wake = readWakeFile(this.#locate());
    } catch {
      return undefined;
    }
    if (wake === "invalid") {
      return undefined;
    }
    if (wake === "absent") {
      this.#seen ??= 0;
      return undefined;
    }
    if (this.#seen === undefined && this.#waiting !== undefined) {
      this.#check(this.#waiting, wake.seq);
      return undefined;
    }
    if (this.#seen !== undefined && wake.seq <= this.#seen) {
      return undefined;
    }
    if (!announce(wake)) {
      return undefined;
    }
    this.#seen = wake.seq;
    return wake;
  }

  #check(waiting: () => Promise<boolean>, seq: number): void {
    if (this.#checking) {
      return;
    }
    this.#checking = true;
    void waiting()
      .catch(() => true)
      .then((pending) => {
        this.#seen ??= pending ? seq - 1 : seq;
        this.#checking = false;
      });
  }
}
