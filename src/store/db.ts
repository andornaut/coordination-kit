// The coordination journal is authoritative. Projections are disposable in-memory indexes.
import { lstatSync } from "node:fs";
import { join } from "node:path";

import type { Clock } from "../core/clock.ts";
import { type Layout, STATE_DIR_NAME } from "../core/configuration/layout.ts";
import { isIgnored, systemGit } from "../core/git.ts";
import { canonicalJson, eventHash, freezeJson } from "./eventCodec.ts";
import {
  type FileJournal,
  type FileJournalOptions,
  journalVerified,
  openFileJournal,
} from "./files/journal.ts";
import { ProjectionIndex } from "./projectionIndex.ts";
import { PROJECTIONS } from "./projections.ts";
import { readForm, type RecordedEvent, recordedForm, RENAME_KIND } from "./recorded.ts";
import { NameHistory, renameEvent, type Renames, type RenameStep, renameStep } from "./renames.ts";
import {
  ensure,
  EVENT_KIND,
  type EventInput,
  GENESIS,
  type JournalHead,
  type JsonObject,
  ReasonedStoreError,
  reasonLine,
  type StoredEvent,
  StoreError,
} from "./types.ts";
export const MEMORY = ":memory:";

export function storePath({ varDir }: Pick<Layout, "varDir">): string {
  return join(varDir, "coordination");
}

/**
 * The plan of a move of the workspace to another folder, from the moment that the other folder has the
 * store until the configuration here is gone.
 */
export const workspaceMoveFile = ({ varDir }: Pick<Layout, "varDir">): string =>
  join(varDir, "workspace-move.json");

/** Refuse to write in a store that a move of the workspace has copied already, or whose workspace has gone. */
function refuseMoved(layout: Layout): void {
  if (lstatSync(workspaceMoveFile(layout), { throwIfNoEntry: false }) !== undefined) {
    throw new ReasonedStoreError(
      "move-pending",
      reasonLine(`finish it first in ${layout.root}: run the same workspace move again`),
    );
  }
  if (lstatSync(layout.configFile, { throwIfNoEntry: false }) === undefined) {
    throw new StoreError("config-conflict");
  }
}

interface AppendResult {
  readonly event: StoredEvent;
  readonly duplicate: boolean;
}

interface VerifyResult {
  readonly events: number;
  readonly head: JournalHead;
}

export interface StoreContext {
  readonly clock: Clock;
  readonly env: NodeJS.ProcessEnv;
}

export const READ_ONLY_CLOCK: Clock = () => {
  throw new StoreError("store-read-only");
};

/** `events` renumbered from seq 1 into a new hash chain. */
function rechain(events: readonly RecordedEvent[]): RecordedEvent[] {
  let prevHash = GENESIS;
  return events.map(({ actor, at, key, kind, payload }, offset) => {
    const draft = { actor, at, key, kind, payload, prevHash, seq: offset + 1 };
    const event = { ...draft, hash: eventHash(draft) };
    prevHash = event.hash;
    return event;
  });
}

/** The journal path of the layout's store. Only a confirmed missing lock means no store. */
function layoutJournal(layout: Layout): { readonly path: string; readonly exists: boolean } {
  const path = storePath(layout);
  return {
    exists: lstatSync(join(path, "writer.lock"), { throwIfNoEntry: false }) !== undefined,
    path,
  };
}

/** Refuse state that Git does not ignore in a root without a store; a store proves the check. */
export function requireIgnoredState(context: StoreContext, layout: Layout): void {
  if (
    !layoutJournal(layout).exists &&
    !isIgnored(systemGit(context.env), layout.root, `${STATE_DIR_NAME}/coordination/`)
  ) {
    throw new StoreError("state-not-ignored");
  }
}

/** One view of a file journal, or a disposable replay used to inspect a detached snapshot. */
export class Store {
  readonly path: string;
  readonly #clock: Clock;
  readonly #files: FileJournal | undefined;
  #events: RecordedEvent[] = [];
  /** Each event as it reads under current names. */
  #views: StoredEvent[] = [];
  /** The renames recorded in the journal. */
  #names = new NameHistory();
  #keys = new Map<string, RecordedEvent>();
  /** Renamed keys of views whose key embeds a renamed project or role. */
  #viewKeys = new Map<string, StoredEvent>();
  #kinds = new Map<string, RecordedEvent[]>();
  #index = new ProjectionIndex();
  #writing = false;
  #closed = false;

  private constructor(clock: Clock, path: string, files?: FileJournal) {
    this.path = path;
    this.#clock = clock;
    this.#files = files;
  }

  /** Open a bare journal, or create a disposable in-memory store. */
  static open(clock: Clock, path: string, options?: FileJournalOptions): Store {
    if (path === MEMORY) {
      return new Store(clock, path);
    }
    const journal = openFileJournal(path, options);
    const store = new Store(clock, path, journal);
    store.#replay(journal.events()!);
    return store;
  }

  /** Independently validate and replay detached events, without writing a local journal. */
  static fromEvents(clock: Clock, events: readonly RecordedEvent[]): Store {
    const store = new Store(clock, MEMORY);
    store.#replay(events);
    return store;
  }

  /** Open the layout's store for writing. Creating it requires Git to ignore the journal. */
  static forLayout(context: StoreContext, layout: Layout): Store {
    refuseMoved(layout);
    requireIgnoredState(context, layout);
    // A move can begin or end while this store is open.
    return Store.open(context.clock, storePath(layout), { guard: () => refuseMoved(layout) });
  }

  /** Open the layout's store read-only, or null when it has none. */
  static readLayout(layout: Layout, options?: FileJournalOptions): Store | null {
    const { exists, path } = layoutJournal(layout);
    return exists ? Store.open(READ_ONLY_CLOCK, path, options) : null;
  }

  get index(): ProjectionIndex {
    this.#ensureOpen();
    return this.#index;
  }

  close(): void {
    this.#closed = true;
  }

  #ensureOpen(): void {
    if (this.#closed) {
      throw new StoreError("store-closed");
    }
  }

  now(): string {
    return this.#clock().toISOString();
  }

  /** Read the events committed since this view, or the whole journal again after a prune. */
  refresh(): void {
    this.#ensureOpen();
    if (!this.#writing && this.#files !== undefined) {
      this.#catchUp(this.#files);
    }
  }

  #catchUp(journal: Pick<FileJournal, "events">): void {
    const events = journal.events(this.head());
    if (events !== undefined) {
      this.#replay(events);
      return;
    }
    // `store prune` replaced the journal: every row, key and name is read again.
    this.#reset();
    this.#replay(journal.events()!);
  }

  #reset(): void {
    this.#events = [];
    this.#views = [];
    this.#names = new NameHistory();
    this.#keys = new Map();
    this.#viewKeys = new Map();
    this.#kinds = new Map();
    this.#index = new ProjectionIndex();
  }

  /** Nested operations join the outer transaction and its journal writer lock. */
  transaction<T>(body: () => T): T {
    this.#ensureOpen();
    if (this.#clock === READ_ONLY_CLOCK) {
      throw new StoreError("store-read-only");
    }
    if (this.#writing) {
      return body();
    }
    const files = this.#files;
    if (files === undefined) {
      return this.#transaction(body);
    }
    return files.withWriter((writer) => {
      this.#catchUp(writer);
      const before = this.head().seq;
      return this.#transaction(() => {
        const result = body();
        if (result instanceof Promise) {
          throw new StoreError("async-store-transaction");
        }
        writer.commit(this.#events.slice(before));
        return result;
      });
    });
  }

  /**
   * Replace the journal with the recorded events `keep` selects, in order and renumbered from seq
   * 1, under the writer lock, and read the new journal.
   */
  rewrite(keep: (events: readonly RecordedEvent[]) => readonly RecordedEvent[]): VerifyResult {
    this.#ensureOpen();
    ensure(this.#clock !== READ_ONLY_CLOCK, "store-read-only");
    const files = this.#files;
    ensure(files !== undefined && !this.#writing, "store-rewrite-unavailable");
    return files.withWriter((writer) => {
      this.#catchUp(writer);
      const events = rechain(keep(this.#events));
      writer.replace(events);
      this.#reset();
      this.#replay(events);
      return { events: events.length, head: this.head() };
    });
  }

  #transaction<T>(body: () => T): T {
    const index = this.#index;
    const length = this.#events.length;
    const [views, viewKeys, names] = [this.#views, this.#viewKeys, this.#names.size];
    this.#writing = true;
    try {
      return index.transaction(body);
    } catch (error) {
      // A rename read every earlier event again into new views; the earlier ones still hold.
      if (this.#names.size !== names) {
        this.#names.truncate(names);
      }
      this.#views = views;
      this.#viewKeys = viewKeys;
      while (views.length > length) {
        const view = views.pop()!;
        if (viewKeys.get(view.key) === view) {
          viewKeys.delete(view.key);
        }
      }
      while (this.#events.length > length) {
        const event = this.#events.pop()!;
        this.#keys.delete(event.key);
        this.#kinds.get(event.kind)!.pop();
      }
      this.#index = index;
      throw error;
    } finally {
      this.#writing = false;
    }
  }

  #replay(events: readonly RecordedEvent[]): void {
    if (events.length === 0) {
      return;
    }
    this.#transaction(() => {
      // Renames in the batch apply to the events before them, so they are known first.
      let renamed = false;
      for (const event of events) {
        const step = event.kind === RENAME_KIND ? renameStep(readForm(event)) : undefined;
        if (step !== undefined && !this.#names.has(event.seq)) {
          this.#names.add(event.seq, step);
          renamed = true;
        }
      }
      if (renamed && this.#events.length > 0) {
        this.#reread();
      }
      let { hash: prevHash, seq } = this.head();
      for (const event of events) {
        // A journal event is frozen once its hash is checked. verify() hashes every event again.
        if (
          event.seq !== seq + 1 ||
          event.prevHash !== prevHash ||
          !(journalVerified(event) || eventHash(event) === event.hash)
        ) {
          throw new StoreError("chain-broken", `at seq ${event.seq}`);
        }
        this.#insert(event);
        seq = event.seq;
        prevHash = event.hash;
      }
    });
  }

  head(): JournalHead {
    this.#ensureOpen();
    const last = this.#events.at(-1);
    return last === undefined ? { hash: GENESIS, seq: 0 } : { hash: last.hash, seq: last.seq };
  }

  /** The event with this key, or the one whose key reads as it under current names. */
  event(key: string): StoredEvent | undefined {
    this.#ensureOpen();
    const event = this.#keys.get(key);
    return event === undefined ? this.#viewKeys.get(key) : this.#views[event.seq - 1];
  }

  eventAt(seq: number): StoredEvent | undefined {
    this.#ensureOpen();
    return this.#views[seq - 1];
  }

  append(input: EventInput): AppendResult {
    if (!EVENT_KIND.test(input.kind) || input.key === "") {
      throw new StoreError("event-invalid");
    }
    return this.transaction(() => {
      const existing = this.event(input.key);
      if (existing !== undefined) {
        return { duplicate: true, event: existing };
      }
      const head = this.head();
      const { actor, payload } = recordedForm(input);
      const draft = {
        actor: {
          conversation: actor.conversation,
          crew: actor.crew,
          ...(actor.worker === undefined ? {} : { worker: actor.worker }),
        },
        at: input.at ?? this.now(),
        key: input.key,
        kind: input.kind,
        payload: JSON.parse(canonicalJson(payload)) as JsonObject,
        prevHash: head.hash,
        seq: head.seq + 1,
      };
      return { duplicate: false, event: this.#insert({ ...draft, hash: eventHash(draft) }) };
    });
  }

  /**
   * Append an event that the caller's state check found new. An existing key is
   * `event-key-conflict`, never a silent duplicate.
   */
  record(input: EventInput): StoredEvent {
    return this.transaction(() => {
      const { duplicate, event } = this.append(input);
      if (duplicate) {
        throw new ReasonedStoreError("event-key-conflict", reasonLine(input.key));
      }
      return event;
    });
  }

  #insert(event: RecordedEvent): StoredEvent {
    if (this.#keys.has(event.key)) {
      throw new StoreError("event-key-duplicate", `at seq ${event.seq}`);
    }
    freezeJson(event.payload);
    Object.freeze(event.actor);
    Object.freeze(event);
    const step = event.kind === RENAME_KIND ? renameStep(readForm(event)) : undefined;
    if (step !== undefined && !this.#names.has(event.seq)) {
      this.#names.add(event.seq, step);
      this.#reread();
    }
    this.#events.push(event);
    const view = this.#viewOf(event);
    this.#views.push(view);
    this.#keys.set(event.key, event);
    if (view.key !== event.key && !this.#viewKeys.has(view.key)) {
      this.#viewKeys.set(view.key, view);
    }
    const kind = this.#kinds.get(event.kind);
    if (kind === undefined) {
      this.#kinds.set(event.kind, [event]);
    } else {
      kind.push(event);
    }
    this.#project(this.#index, view);
    return view;
  }

  /** The event as it reads under the renames recorded after it. */
  #viewOf(event: RecordedEvent): StoredEvent {
    const renames = this.#names.at(event.seq);
    const read = readForm(event);
    const view = renames === undefined ? read : renameEvent(renames, read);
    freezeJson(view.payload);
    Object.freeze(view.actor);
    return Object.freeze(view);
  }

  /** Read every event again under the current renames, into new views and a new index. */
  #reread(): void {
    const views = this.#events.map((event) => this.#viewOf(event));
    const viewKeys = new Map<string, StoredEvent>();
    const index = new ProjectionIndex();
    for (const [offset, view] of views.entries()) {
      if (view.key !== this.#events[offset]!.key && !viewKeys.has(view.key)) {
        viewKeys.set(view.key, view);
      }
      this.#project(index, view);
    }
    this.#views = views;
    this.#viewKeys = viewKeys;
    this.#index = index;
  }

  /** The renames recorded in the journal, in order. */
  renameSteps(): readonly RenameStep[] {
    this.#ensureOpen();
    return this.#names.steps();
  }

  /** The current name of every project ID and address the journal renamed. */
  renames(): Renames | undefined {
    this.#ensureOpen();
    return this.#names.current();
  }

  #project(index: ProjectionIndex, event: StoredEvent): void {
    for (const projection of PROJECTIONS) {
      projection.apply[event.kind]?.(index, event);
    }
  }

  /**
   * Events in sequence order, optionally of the given kinds, as they read under current names. The
   * journal keeps the recorded bytes.
   */
  events({ kinds = [] }: { readonly kinds?: readonly string[] } = {}): StoredEvent[] {
    this.#ensureOpen();
    if (kinds.length === 0) {
      return [...this.#views];
    }
    return [...new Set(kinds)]
      .flatMap((kind) => this.#kinds.get(kind)?.map(({ seq }) => this.#views[seq - 1]!) ?? [])
      .sort((a, b) => a.seq - b.seq);
  }

  verify(): VerifyResult {
    let prev = GENESIS;
    let seq = 0;
    this.#ensureOpen();
    for (const event of this.#events) {
      if (event.seq !== seq + 1 || event.prevHash !== prev || eventHash(event) !== event.hash) {
        throw new StoreError("chain-broken", `at seq ${event.seq}`);
      }
      prev = event.hash;
      seq = event.seq;
    }
    return { events: seq, head: { hash: prev, seq } };
  }
}
