// The coordination journal is authoritative. Projections are disposable in-memory indexes.
import { join } from "node:path";

import type { Clock } from "../core/clock.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { stateRoot } from "../core/configuration/stateRoot.ts";
import { systemGit } from "../core/git.ts";
import { canonicalJson, eventHash, sha256 } from "./eventCodec.ts";
import type { FileProjection } from "./fileProjection.ts";
import { assertCheckoutBinding, fileAuthority } from "./files/authority.ts";
import {
  type CompactionCheckpoint,
  verifyCompactionCheckpoint,
} from "./files/compaction/checkpoint.ts";
import { openFileJournal } from "./files/journal.ts";
import { fileLayoutProjection } from "./files/runtime.ts";
import { type LegacyArchiveMetadata, legacyCompletionFingerprint } from "./legacyArchive.ts";
import { ProjectionIndex } from "./projectionIndex.ts";
import { PROJECTIONS } from "./projections.ts";
import { renameEvent, type Renames } from "./renames.ts";
import {
  type Actor,
  type EventInput,
  GENESIS,
  type JournalHead,
  type Json,
  type JsonObject,
  type StoredEvent,
  StoreError,
} from "./types.ts";
import { UPGRADE_ACTOR, UPGRADE_KEY, UPGRADE_KIND } from "./upgrade.ts";

/** Rolls back a transaction whose only event would be the upgrade marker. */
class Unwritten extends Error {
  readonly result: unknown;

  constructor(result: unknown) {
    super("unwritten");
    this.result = result;
  }
}

export const MEMORY = ":memory:";

/** Wake files and exported evidence still use the configured state root. */
export function storeRoot(layout: Layout): string {
  return stateRoot(layout);
}

export function storePath(layout: Layout): string {
  return join(layout.varDir, "coordination");
}

/** A legacy path is checked for pending authority only. Its bytes are never opened. */
export function legacyStorePath(layout: Layout): string {
  return join(storeRoot(layout), "coordination.db");
}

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

function freezeJson(value: Json): void {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const member of Object.values(value)) {
      freezeJson(member);
    }
    Object.freeze(value);
  }
}

/** One view of a file journal, or a disposable replay used to inspect a detached snapshot. */
export class Store {
  readonly path: string;
  readonly #clock: Clock;
  readonly #files: FileProjection | undefined;
  readonly #events: StoredEvent[] = [];
  /** Each event as it reads under current names; the same object when no name changed. */
  readonly #views: StoredEvent[] = [];
  readonly #renames: Renames | undefined;
  readonly #keys = new Map<string, StoredEvent>();
  /** Renamed keys of views whose key embeds a renamed app or role. */
  readonly #viewKeys = new Map<string, StoredEvent>();
  readonly #kinds = new Map<string, StoredEvent[]>();
  readonly #checkpointHead: CompactionCheckpoint["head"] | undefined;
  readonly #generationReset: CompactionCheckpoint["head"] | undefined;
  readonly #reducedDigests = new Map<number, string>();
  readonly #retiredBodies = new Set<number>();
  readonly #retiredTransport = new Set<number>();
  readonly #archiveMetadata = new Map<number, LegacyArchiveMetadata>();
  readonly #archivedCompletions = new Map<string, { readonly id: string; readonly seq: number }>();
  #index = new ProjectionIndex();
  #writing = false;
  #closed = false;

  private constructor(
    clock: Clock,
    path: string,
    files?: FileProjection,
    checkpoint?: CompactionCheckpoint,
    renames?: Renames,
  ) {
    this.path = path;
    this.#clock = clock;
    this.#files = files;
    this.#renames = renames ?? files?.renames;
    this.#checkpointHead = checkpoint?.head;
    const generationReset = checkpoint?.generationReset;
    this.#generationReset =
      generationReset === undefined ? undefined : Object.freeze({ ...generationReset });
    for (const {
      bodyRetired,
      event,
      legacyArchive,
      reducedDigest,
      transportRetired,
    } of checkpoint?.entries ?? []) {
      if (reducedDigest !== undefined) {
        this.#reducedDigests.set(event.seq, reducedDigest);
      }
      if (bodyRetired === true) {
        this.#retiredBodies.add(event.seq);
      }
      if (transportRetired === true) {
        this.#retiredTransport.add(event.seq);
      }
      if (legacyArchive !== undefined) {
        const { id, to } = event.payload;
        const { completionFingerprints, provenance } = legacyArchive;
        if (
          reducedDigest === undefined ||
          (event.kind !== "msg.imported" && event.kind !== "msg.sent") ||
          event.payload.body !== undefined ||
          typeof id !== "string" ||
          typeof to !== "string" ||
          (provenance !== "recipient-closed" && provenance !== "import-only") ||
          !Array.isArray(completionFingerprints) ||
          completionFingerprints.some(
            (value, index) =>
              typeof value !== "string" ||
              !/^[0-9a-f]{64}$/.test(value) ||
              (index > 0 && completionFingerprints[index - 1]! >= value),
          ) ||
          (event.kind === "msg.sent" &&
            (completionFingerprints.length !== 0 || provenance === "import-only"))
        ) {
          throw new StoreError("checkpoint-legacy-archive-invalid");
        }
        this.#archiveMetadata.set(
          event.seq,
          Object.freeze({
            completionFingerprints: Object.freeze([...completionFingerprints]),
            provenance,
          }),
        );
        for (const fingerprint of completionFingerprints) {
          const key = JSON.stringify([this.#renames?.role(to) ?? to, fingerprint]);
          // Checkpoint entries are in the original journal order.
          if (!this.#archivedCompletions.has(key)) {
            this.#archivedCompletions.set(key, Object.freeze({ id, seq: event.seq }));
          }
        }
      }
    }
  }

  /** Open a bare journal, or create a disposable in-memory store. */
  static open(clock: Clock, path: string): Store {
    return path === MEMORY
      ? new Store(clock, path)
      : Store.openFileProjection(clock, path, {
          journal: openFileJournal(path),
          records: () => [],
        });
  }

  /**
   * Independently validate and replay detached events, without writing a local journal, reading
   * them under `renames` when given.
   */
  static fromEvents(clock: Clock, events: readonly StoredEvent[], renames?: Renames): Store {
    const store = new Store(clock, MEMORY, undefined, undefined, renames);
    store.#replay(events);
    return store;
  }

  static forLayout(
    context: StoreContext,
    layout: Layout,
    options: { readonly createMissing?: boolean } = {},
  ): Store {
    const selected = fileAuthority(systemGit(context.env), layout, legacyStorePath(layout), {
      create: options.createMissing !== false,
    });
    return selected === null
      ? Store.open(context.clock, MEMORY)
      : Store.#openSelectedFiles(context.clock, layout, selected);
  }

  static readLayout(
    context: Pick<StoreContext, "env">,
    layout: Layout,
    mode?: "inspect",
  ): Store | null {
    const selected = fileAuthority(systemGit(context.env), layout, legacyStorePath(layout));
    return selected === null
      ? null
      : Store.#openSelectedFiles(READ_ONLY_CLOCK, layout, selected, mode);
  }

  static #openSelectedFiles(
    clock: Clock,
    layout: Layout,
    { path, receipt }: NonNullable<ReturnType<typeof fileAuthority>>,
    mode?: "inspect",
  ): Store {
    const binding = () => assertCheckoutBinding(layout, legacyStorePath(layout), receipt);
    const store = Store.openFileProjection(
      clock,
      path,
      fileLayoutProjection(layout, path, binding, mode),
    );
    const { hash, seq } = receipt.head;
    if (seq !== 0 && store.eventAt(seq)?.hash !== hash) {
      throw new StoreError("migration-file-origin-mismatch");
    }
    return store;
  }

  static openFileProjection(clock: Clock, path: string, files: FileProjection): Store {
    const proof = files.checkpoint;
    const checkpoint = proof && verifyCompactionCheckpoint(proof.value, proof.receipt);
    const store = new Store(clock, path, files, checkpoint);
    if (checkpoint !== undefined) {
      store.#replay(
        checkpoint.entries.map(({ event }) => event),
        true,
      );
      store.#verifyCheckpointHead();
    }
    store.#replay(files.journal.events(checkpoint?.head.seq));
    return store;
  }

  get index(): ProjectionIndex {
    this.#ensureOpen();
    return this.#index;
  }

  get fileBacked(): boolean {
    return this.#files !== undefined;
  }

  compactedEventSequences(): ReadonlySet<number> {
    return new Set(this.#reducedDigests.keys());
  }

  generationResetHead(): CompactionCheckpoint["head"] | undefined {
    this.#ensureOpen();
    return this.#generationReset;
  }

  /** A body retired by the reset stays unavailable even when its dedupe evidence survives. */
  messageBodyRetired(seq: number): boolean {
    this.#ensureOpen();
    return this.#retiredBodies.has(seq);
  }

  legacyArchiveMetadata(seq: number): LegacyArchiveMetadata | undefined {
    this.#ensureOpen();
    return this.#archiveMetadata.get(seq);
  }

  archivedLegacyCompletion(
    to: string,
    sha: string,
  ): { readonly id: string; readonly seq: number } | undefined {
    this.#ensureOpen();
    return this.#archivedCompletions.get(JSON.stringify([to, legacyCompletionFingerprint(sha)]));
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

  /** Recheck a long-lived view before acting on work that may have changed during native I/O. */
  refresh(): void {
    this.#ensureOpen();
    if (!this.#writing && this.#files !== undefined) {
      this.#files.assertCurrent?.();
      this.#replay(this.#files.journal.events(this.head().seq));
      this.#files.assertCurrent?.();
    }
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
    return files.journal.withWriter((writer) => {
      this.#replay(writer.events(this.head().seq));
      const before = this.head().seq;
      try {
        return this.#transaction(() => {
          const marked = this.#markUpgrade(files);
          const result = body();
          if (result instanceof Promise) {
            throw new StoreError("async-store-transaction");
          }
          const events = this.#events.slice(before);
          if (marked && events.length === 1) {
            // A transaction that writes nothing else leaves the store unmarked.
            throw new Unwritten(result);
          }
          if (events.length > 0) {
            writer.commit(events, files.records(this.#index, before, events, this));
          }
          return result;
        });
      } catch (error) {
        if (error instanceof Unwritten) {
          return error.result as T;
        }
        throw error;
      }
    });
  }

  /** Record the upgrade marker ahead of the first write that finds none; see `upgrade.ts`. */
  #markUpgrade(files: FileProjection): boolean {
    if (files.upgrade === undefined || this.#keys.has(UPGRADE_KEY)) {
      return false;
    }
    this.append({
      actor: UPGRADE_ACTOR,
      key: UPGRADE_KEY,
      kind: UPGRADE_KIND,
      payload: files.upgrade,
    });
    return true;
  }

  #transaction<T>(body: () => T): T {
    const index = this.#index;
    const length = this.#events.length;
    this.#writing = true;
    try {
      return index.transaction(body);
    } catch (error) {
      while (this.#events.length > length) {
        const event = this.#events.pop()!;
        const view = this.#views.pop()!;
        this.#keys.delete(event.key);
        if (view.key !== event.key && this.#viewKeys.get(view.key) === view) {
          this.#viewKeys.delete(view.key);
        }
        this.#kinds.get(event.kind)!.pop();
      }
      this.#index = index;
      throw error;
    } finally {
      this.#writing = false;
    }
  }

  #verifyCheckpointHead(): void {
    const head = this.#checkpointHead;
    if (head !== undefined && head.seq > 0 && this.eventAt(head.seq)?.hash !== head.hash) {
      throw new StoreError("checkpoint-proof-mismatch");
    }
  }

  #authentic(event: StoredEvent, allowReduced: boolean): boolean {
    const reducedDigest = allowReduced ? this.#reducedDigests.get(event.seq) : undefined;
    return reducedDigest === undefined
      ? eventHash(event) === event.hash
      : sha256(canonicalJson(event)) === reducedDigest;
  }

  #replay(events: readonly StoredEvent[], allowReduced = false): void {
    if (events.length === 0) {
      return;
    }
    this.#transaction(() => {
      let { hash: prevHash, seq } = this.head();
      for (const event of events) {
        if (
          event.seq !== seq + 1 ||
          event.prevHash !== prevHash ||
          !this.#authentic(event, allowReduced)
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
    this.#events.push(event);
    const view = this.#renames === undefined ? event : renameEvent(this.#renames, event);
    if (view !== event) {
      freezeJson(view.payload);
      Object.freeze(view.actor);
      Object.freeze(view);
    }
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

  #project(index: ProjectionIndex, event: StoredEvent): void {
    if (!this.#retiredTransport.has(event.seq)) {
      this.#applyProjections(index, event);
    }
    if (event.seq === this.#generationReset?.seq) {
      this.#resetPendingWakes(index);
    }
  }

  /** Recompute logical unread work without disturbing a wake the reset explicitly kept. */
  #resetPendingWakes(index: ProjectionIndex): void {
    const unread = new Set<string>();
    for (const { state, to_role } of index.rows("messages")) {
      if (state === "sent" && typeof to_role === "string") {
        unread.add(to_role);
      }
    }
    for (const row of index.rows("wake_state")) {
      if (typeof row.role === "string") {
        index.put("wake_state", [row.role], { ...row, pending: unread.delete(row.role) ? 1 : 0 });
      }
    }
    for (const role of unread) {
      index.put("wake_state", [role], { outstanding: null, pending: 1, role });
    }
  }

  #applyProjections(index: ProjectionIndex, event: StoredEvent): void {
    let projected = event;
    if (this.#reducedDigests.has(event.seq)) {
      if (event.kind === "session.started") {
        return;
      }
      if (event.kind === "msg.sent" || event.kind === "msg.imported") {
        projected = { ...event, payload: { ...event.payload, body: "" } };
      }
    }
    for (const projection of PROJECTIONS) {
      projection.apply[projected.kind]?.(index, projected);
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
    this.#verifyCheckpointHead();
    let prev = GENESIS;
    let seq = 0;
    this.#ensureOpen();
    for (const event of this.#events) {
      if (event.seq !== seq + 1 || event.prevHash !== prev || !this.#authentic(event, true)) {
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
