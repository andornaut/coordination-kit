// The coordination journal: immutable batches of hash-chained events in `journal/batches/`, one
// per transaction, each named after its first sequence number. One writer at a time holds
// `writer.lock`, and readers hold it shared. `store prune` writes a fresh journal beside the
// current one and swaps it in under the writer lock.
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import { fsyncDirectory, writeDurable } from "../../core/files/durable.ts";
import { holdLock, LockBusy } from "../../core/files/lock.ts";
import { SHA256_HEX } from "../../core/ids.ts";
import { isRecord } from "../../core/validate.ts";
import { canonicalJson, eventHash, freezeJson } from "../eventCodec.ts";
import type { RecordedEvent } from "../recorded.ts";
import {
  ensure,
  EVENT_KIND,
  GENESIS,
  type JournalHead,
  ReasonedStoreError,
  reasonLine,
  StoreError,
} from "../types.ts";

interface JournalWriter {
  /** The events after `after`, or undefined when the journal no longer holds `after`. */
  events(after?: JournalHead): RecordedEvent[] | undefined;
  /** Append one batch that continues the journal. */
  commit(events: readonly RecordedEvent[]): void;
  /** Replace the whole journal with `events`, which start a new chain at seq 1. */
  replace(events: readonly RecordedEvent[]): void;
}

export interface FileJournal {
  /** The events after `after`, or undefined when the journal no longer holds `after`. */
  events(after?: JournalHead): RecordedEvent[] | undefined;
  withWriter<T>(run: (writer: JournalWriter) => T): T;
}

export interface FileJournalOptions {
  /** Fail with journal-busy after waiting this many seconds for the lock. Defaults to 5. */
  readonly lockTimeoutSeconds?: number;
  /** Called before each write, and again under its lock. A throw refuses the write. */
  readonly guard?: () => void;
}

const BATCH_FILE = /^\d{16}\.json$/;
const BATCH_SCHEMA = 2;
const START: JournalHead = { hash: GENESIS, seq: 0 };
/** Frozen events parsed from batch bytes whose hashes and in-batch chain this module verified. */
const VERIFIED = new WeakSet<RecordedEvent>();

/** True for an event read from a committed batch, already hashed against its recorded `hash`. */
export function journalVerified(event: RecordedEvent): boolean {
  return VERIFIED.has(event);
}

function batchBytes(events: readonly RecordedEvent[]): string {
  return `${canonicalJson({ events, schema: BATCH_SCHEMA })}\n`;
}

function seqName(seq: number): string {
  return `${String(seq).padStart(16, "0")}.json`;
}

function exists(path: string, directory: boolean): boolean {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) {
    return false;
  }
  ensure(directory ? entry.isDirectory() : entry.isFile(), "journal-path-conflict");
  return true;
}

function nullableText(value: unknown): boolean {
  return value === null || typeof value === "string";
}

function isEvent(value: unknown): value is RecordedEvent {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.seq) &&
    Number(value.seq) > 0 &&
    typeof value.key === "string" &&
    value.key !== "" &&
    typeof value.kind === "string" &&
    EVENT_KIND.test(value.kind) &&
    typeof value.at === "string" &&
    typeof value.prevHash === "string" &&
    SHA256_HEX.test(value.prevHash) &&
    typeof value.hash === "string" &&
    SHA256_HEX.test(value.hash) &&
    isRecord(value.payload) &&
    isRecord(value.actor) &&
    nullableText(value.actor.crew) &&
    nullableText(value.actor.conversation) &&
    (value.actor.worker === undefined || typeof value.actor.worker === "string")
  );
}

/** Check that `events` continue `head`, each hashing to its recorded `hash` under a new key. */
function verifyEvents(events: readonly unknown[], after: JournalHead): RecordedEvent[] {
  const seen = new Set<string>();
  let head = after;
  for (const event of events) {
    if (
      !isEvent(event) ||
      event.seq !== head.seq + 1 ||
      event.prevHash !== head.hash ||
      eventHash(event) !== event.hash ||
      seen.has(event.key)
    ) {
      throw new ReasonedStoreError("journal-chain-broken", `at seq ${head.seq + 1}`);
    }
    head = event;
    seen.add(event.key);
  }
  return events as RecordedEvent[];
}

/** `journal-corrupt` naming the file in `journal/batches/` that cannot be read as a batch. */
function corrupt(filename: string): StoreError {
  return new ReasonedStoreError(
    "journal-corrupt",
    reasonLine(
      `batches/${filename} is no batch of the journal; restore .coordination-kit/ from a backup, ` +
        "as docs/guides/operations.md describes",
    ),
  );
}

function parseBatch(bytes: Buffer, filename: string): RecordedEvent[] {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw corrupt(filename);
  }
  if (!(
    isRecord(value) &&
    value.schema === BATCH_SCHEMA &&
    Array.isArray(value.events) &&
    value.events.length > 0 &&
    isEvent(value.events[0]) &&
    filename === seqName(value.events[0].seq) &&
    bytes.equals(Buffer.from(batchBytes(value.events as RecordedEvent[])))
  )) {
    throw corrupt(filename);
  }
  const first = value.events[0] as RecordedEvent;
  const events = verifyEvents(value.events, { hash: first.prevHash, seq: first.seq - 1 });
  for (const event of events) {
    freezeJson(event);
    VERIFIED.add(event);
  }
  return events;
}

class Journal {
  readonly root: string;
  readonly lock: string;
  readonly current: string;
  /** A complete replacement, renamed into place by `store prune`. */
  readonly next: string;
  /** The replaced journal, deleted once the replacement is in place. */
  readonly old: string;
  readonly lockTimeoutSeconds: number;

  constructor(root: string, lockTimeoutSeconds: number) {
    this.root = root;
    this.lock = join(root, "writer.lock");
    this.current = join(root, "journal");
    this.next = join(root, "journal.next");
    this.old = join(root, "journal.old");
    this.lockTimeoutSeconds = lockTimeoutSeconds;
  }

  /** The batch directory a reader uses: a replacement interrupted between its renames counts. */
  batches(): string {
    const current = join(this.current, "batches");
    return !exists(this.current, true) && exists(this.next, true)
      ? join(this.next, "batches")
      : current;
  }

  files(directory: string): string[] {
    if (!exists(directory, true)) {
      return [];
    }
    const names = readdirSync(directory).filter((name) => !name.startsWith("."));
    const stray = names.find((name) => !BATCH_FILE.test(name));
    if (stray !== undefined) {
      throw corrupt(stray);
    }
    return names.sort();
  }

  read(directory: string, filename: string): RecordedEvent[] {
    return parseBatch(readFileSync(join(directory, filename)), filename);
  }

  /** The events after `after`, or undefined when no batch holds `after` with its hash. */
  events(
    directory: string,
    files: readonly string[],
    after: JournalHead,
  ): RecordedEvent[] | undefined {
    ensure(Number.isSafeInteger(after.seq) && after.seq >= 0, "journal-cursor-invalid");
    let start = 0;
    while (start + 1 < files.length && Number(files[start + 1]!.slice(0, 16)) <= after.seq) {
      start += 1;
    }
    let head = START;
    const events: RecordedEvent[] = [];
    for (const filename of files.slice(start)) {
      const batch = this.read(directory, filename);
      if (head === START && after.seq > 0) {
        const anchor = batch.find((event) => event.seq === after.seq);
        if (anchor?.hash !== after.hash) {
          return undefined;
        }
        head = anchor;
      }
      const first = batch[0]!;
      if (first.seq <= head.seq) {
        events.push(...batch.filter((event) => event.seq > head.seq));
      } else {
        if (first.seq !== head.seq + 1 || first.prevHash !== head.hash) {
          throw new ReasonedStoreError("journal-chain-broken", `at seq ${head.seq + 1}`);
        }
        events.push(...batch);
      }
      head = batch.at(-1)!;
    }
    return after.seq === 0 || head !== START ? events : undefined;
  }

  locked<T>(shared: boolean, run: () => T): T {
    let lock;
    try {
      lock = holdLock(this.lock, {
        readOnly: shared,
        shared,
        timeoutSeconds: this.lockTimeoutSeconds,
      });
    } catch (error) {
      if (error instanceof LockBusy) {
        throw new StoreError("journal-busy");
      }
      throw error;
    }
    try {
      return run();
    } finally {
      lock.release();
    }
  }

  /** Finish or discard an interrupted replacement and remove interrupted batch writes. */
  recover(): void {
    if (!exists(this.current, true) && exists(this.next, true)) {
      renameSync(this.next, this.current);
      fsyncDirectory(this.root);
    }
    for (const path of [this.next, this.old]) {
      if (exists(path, true)) {
        rmSync(path, { force: true, recursive: true });
      }
    }
    const batches = join(this.current, "batches");
    mkdirSync(batches, { mode: 0o700, recursive: true });
    for (const name of readdirSync(batches)) {
      if (name.startsWith(".") && name.endsWith(".tmp")) {
        rmSync(join(batches, name), { force: true });
      }
    }
  }
}

function writeBatch(directory: string, events: readonly RecordedEvent[]): void {
  writeDurable(join(directory, seqName(events[0]!.seq)), batchBytes(events), { exclusive: true });
}

/** Open the journal at `root`, the `coordination` directory of the state directory. */
export function openFileJournal(root: string, options: FileJournalOptions = {}): FileJournal {
  const journal = new Journal(resolve(root), options.lockTimeoutSeconds ?? 5);
  return {
    events(after = START) {
      if (!exists(journal.lock, false)) {
        return after.seq === 0 ? [] : undefined;
      }
      return journal.locked(true, () => {
        const directory = journal.batches();
        return journal.events(directory, journal.files(directory), after);
      });
    },
    withWriter<T>(run: (writer: JournalWriter) => T): T {
      options.guard?.();
      mkdirSync(journal.root, { mode: 0o700, recursive: true });
      return journal.locked(false, () => {
        options.guard?.();
        journal.recover();
        const directory = join(journal.current, "batches");
        const files = journal.files(directory);
        let head: JournalHead | undefined;
        let active = true;
        const tail = (): JournalHead => {
          const last = files.at(-1);
          head ??= last === undefined ? START : journal.read(directory, last).at(-1)!;
          return head;
        };
        try {
          const result = run({
            commit(events) {
              ensure(active, "journal-writer-closed");
              if (events.length === 0) {
                return;
              }
              verifyEvents(events, tail());
              writeBatch(directory, events);
              files.push(seqName(events[0]!.seq));
              head = events.at(-1);
            },
            events(after = START) {
              ensure(active, "journal-writer-closed");
              const events = journal.events(directory, files, after);
              if (events !== undefined) {
                head = events.at(-1) ?? after;
              }
              return events;
            },
            replace(events) {
              ensure(active, "journal-writer-closed");
              verifyEvents(events, START);
              const batches = join(journal.next, "batches");
              mkdirSync(batches, { mode: 0o700, recursive: true });
              if (events.length > 0) {
                writeBatch(batches, events);
              }
              fsyncDirectory(journal.next);
              renameSync(journal.current, journal.old);
              renameSync(journal.next, journal.current);
              fsyncDirectory(journal.root);
              rmSync(journal.old, { force: true, recursive: true });
              files.splice(0, files.length, ...journal.files(directory));
              head = events.at(-1) ?? START;
            },
          });
          ensure(!(result instanceof Promise), "journal-async-writer");
          return result;
        } finally {
          active = false;
        }
      });
    },
  };
}
