// The coordination journal is authoritative. Projections are disposable in-memory indexes.
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { Clock } from "../core/clock.ts";
import { type Layout, STATE_DIR_NAME } from "../core/configuration/layout.ts";
import { stateDirectory } from "../core/configuration/stateDirectory.ts";
import { isIgnored, systemGit } from "../core/git.ts";
import { canonicalJson, eventHash, freezeJson } from "./eventCodec.ts";
import { type FileJournal, journalVerified, openFileJournal } from "./files/journal.ts";
import { ProjectionIndex } from "./projectionIndex.ts";
import { PROJECTIONS } from "./projections.ts";
import { NameHistory, renameEvent, type Renames, type RenameStep, renameStep } from "./renames.ts";
import {
  type Actor,
  ensure,
  type EventInput,
  GENESIS,
  type JournalHead,
  type JsonObject,
  type StoredEvent,
  StoreError,
} from "./types.ts";
export const MEMORY = ":memory:";

/** The state directory holding wake, channel and artifact files beside the journal. */
export function storeRoot(layout: Layout): string {
  return stateDirectory(layout);
}

export function storePath(layout: Layout): string {
  return join(layout.varDir, "coordination");
}

/** The authority receipt of a store an earlier release wrote, before the one-time rewrite. */
const EARLIER_RELEASE_MARKER = "coordination-authority.json";

export interface AppendResult {
  readonly event: StoredEvent;
  readonly duplicate: boolean;
}

export interface VerifyResult {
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
export function rechain(events: readonly StoredEvent[]): StoredEvent[] {
  let prevHash = GENESIS;
  return events.map(({ actor, at, key, kind, payload }, offset) => {
    const draft = { actor, at, key, kind, payload, prevHash, seq: offset + 1 };
    const event = { ...draft, hash: eventHash(draft) };
    prevHash = event.hash;
    return event;
  });
}

/** The journal path of the layout's store, refusing a store an earlier release wrote. */
function layoutJournal(layout: Layout): { readonly path: string; readonly exists: boolean } {
  if (existsSync(join(layout.varDir, EARLIER_RELEASE_MARKER))) {
    throw new StoreError("store-migration-required");
  }
  const path = storePath(layout);
  return { exists: existsSync(join(path, "writer.lock")), path };
}

/** One view of a file journal, or a disposable replay used to inspect a detached snapshot. */
export class Store {
  readonly path: string;
  readonly #clock: Clock;
  readonly #files: FileJournal | undefined;
  #events: StoredEvent[] = [];
  /** Each event as it reads under current names; the same object when no name changed. */
  #views: StoredEvent[] = [];
  /** The renames recorded in the journal. */
  #names = new NameHistory();
  #keys = new Map<string, StoredEvent>();
  /** Renamed keys of views whose key embeds a renamed app or role. */
  #viewKeys = new Map<string, StoredEvent>();
  #kinds = new Map<string, StoredEvent[]>();
  #index = new ProjectionIndex();
  #writing = false;
  #closed = false;

  private constructor(clock: Clock, path: string, files?: FileJournal) {
    this.path = path;
    this.#clock = clock;
    this.#files = files;
  }

  /** Open a bare journal, or create a disposable in-memory store. */
  static open(clock: Clock, path: string): Store {
    return path === MEMORY
      ? new Store(clock, path)
      : Store.openJournal(clock, path, openFileJournal(path));
  }

  /** Independently validate and replay detached events, without writing a local journal. */
  static fromEvents(clock: Clock, events: readonly StoredEvent[]): Store {
    const store = new Store(clock, MEMORY);
    store.#replay(events);
    return store;
  }

  /** Open the layout's store for writing. Creating it requires Git to ignore the journal. */
  static forLayout(context: StoreContext, layout: Layout): Store {
    const { exists, path } = layoutJournal(layout);
    if (
      !exists &&
      !isIgnored(systemGit(context.env), layout.root, `${STATE_DIR_NAME}/coordination/`)
    ) {
      throw new StoreError("state-not-ignored");
    }
    return Store.open(context.clock, path);
  }

  /** Open the layout's store read-only, or null when it has none. */
  static readLayout(context: Pick<StoreContext, "env">, layout: Layout): Store | null {
    const { exists, path } = layoutJournal(layout);
    return exists ? Store.open(READ_ONLY_CLOCK, path) : null;
  }

  static openJournal(clock: Clock, path: string, journal: FileJournal): Store {
    const store = new Store(clock, path, journal);
    store.#replay(journal.events()!);
    return store;
  }

  get index(): ProjectionIndex {
    this.#ensureOpen();
    return this.#index;
  }

  get fileBacked(): boolean {
    return this.#files !== undefined;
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
  rewrite(keep: (events: readonly StoredEvent[]) => readonly StoredEvent[]): VerifyResult {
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

  #replay(events: readonly StoredEvent[]): void {
    if (events.length === 0) {
      return;
    }
    this.#transaction(() => {
      // Renames in the batch apply to the events before them, so they are known first.
      let renamed = false;
      for (const event of events) {
        const step = renameStep(event);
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
  eventByKey(key: string): StoredEvent | undefined {
    this.#ensureOpen();
    const event = this.#keys.get(key);
    return event === undefined ? this.#viewKeys.get(key) : this.#views[event.seq - 1];
  }

  event(key: string): StoredEvent | undefined {
    return this.eventByKey(key);
  }

  eventAt(seq: number): StoredEvent | undefined {
    this.#ensureOpen();
    return this.#views[seq - 1];
  }

  append(input: EventInput): AppendResult {
    if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(input.kind) || input.key === "") {
      throw new StoreError("invalid-event");
    }
    return this.transaction(() => {
      const existing = this.eventByKey(input.key);
      if (existing !== undefined) {
        return { duplicate: true, event: existing };
      }
      const head = this.head();
      const payload = JSON.parse(canonicalJson(input.payload)) as JsonObject;
      const actor: Actor = {
        nativeId: input.actor.nativeId,
        role: input.actor.role,
        ...(input.actor.worker === undefined ? {} : { worker: input.actor.worker }),
      };
      const draft = {
        actor,
        at: input.at ?? this.now(),
        key: input.key,
        kind: input.kind,
        payload,
        prevHash: head.hash,
        seq: head.seq + 1,
      };
      const event: StoredEvent = { ...draft, hash: eventHash(draft) };
      this.#insert(event);
      return { duplicate: false, event };
    });
  }

  #insert(event: StoredEvent): void {
    if (this.#keys.has(event.key)) {
      throw new StoreError("duplicate-event-key", `at seq ${event.seq}`);
    }
    freezeJson(event.payload);
    Object.freeze(event.actor);
    Object.freeze(event);
    const step = renameStep(event);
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
  }

  /** The event as it reads under the renames recorded after it. */
  #viewOf(event: StoredEvent): StoredEvent {
    const renames = this.#names.at(event.seq);
    const view = renames === undefined ? event : renameEvent(renames, event);
    if (view !== event) {
      freezeJson(view.payload);
      Object.freeze(view.actor);
      Object.freeze(view);
    }
    return view;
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

  /** The current name of every app ID and role key the journal renamed. */
  renames(): Renames | undefined {
    this.#ensureOpen();
    return this.#names.at(0);
  }

  #project(index: ProjectionIndex, event: StoredEvent): void {
    for (const projection of PROJECTIONS) {
      projection.apply[event.kind]?.(index, event);
    }
  }

  /**
   * Events in sequence order after the cursor, optionally of the given kinds, as they read under
   * current names. The journal keeps the recorded bytes.
   */
  events({
    afterSeq = 0,
    kinds = [],
  }: { readonly afterSeq?: number; readonly kinds?: readonly string[] } = {}): StoredEvent[] {
    this.#ensureOpen();
    if (kinds.length === 0) {
      return this.#views.slice(Math.max(0, Math.floor(afterSeq)));
    }
    return [...new Set(kinds)]
      .flatMap(
        (kind) =>
          this.#kinds
            .get(kind)
            ?.filter(({ seq }) => seq > afterSeq)
            .map(({ seq }) => this.#views[seq - 1]!) ?? [],
      )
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

  rebuild(): VerifyResult {
    return this.transaction(() => {
      const verified = this.verify();
      const index = new ProjectionIndex();
      for (const event of this.#views) {
        this.#project(index, event);
      }
      this.#index = index;
      return verified;
    });
  }
}
