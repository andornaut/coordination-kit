import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { TEST_CLOCK } from "../core/testFixtures.ts";
import { Store } from "./db.ts";
import { canonicalJson, eventHash, sha256 } from "./eventCodec.ts";
import type { CompactionCheckpoint } from "./files/compaction/checkpoint.ts";
import { prepareGenerationResetCheckpoint } from "./files/compaction/generationResetCheckpoint.ts";
import {
  type FileCheckpointQualifier,
  selectedFileCheckpoint,
} from "./files/compaction/generationSource.ts";
import { applyFileHistoryPrune, planFileHistoryPrune } from "./files/compaction/historyPrune.ts";
import { openFileJournal } from "./files/journal.ts";
import type { StoredEvent } from "./types.ts";

vi.mock("./eventCodec.ts", async (original) => {
  const codec = await original<typeof import("./eventCodec.ts")>();
  return {
    ...codec,
    canonicalJson: vi.fn(codec.canonicalJson),
    eventHash: vi.fn(codec.eventHash),
    sha256: vi.fn(codec.sha256),
  };
});

const ACTOR = { nativeId: "00000000-0000-4000-8000-000000000001", role: "tester" };
const BODY = "A closed synthetic message.";

beforeEach(() => vi.clearAllMocks());

function open(root: string): Store {
  const projection = selectedFileCheckpoint(root) ?? { journal: openFileJournal(root) };
  return Store.openFileProjection(TEST_CLOCK, root, { ...projection, records: () => [] });
}

/** A file journal of several batches with two closed messages and some ordinary events. */
function fixture(): { readonly root: string; readonly anchor: StoredEvent } {
  const root = join(mkdtempSync(join(tmpdir(), "store-open-verification-")), "coordination");
  const store = Store.openFileProjection(TEST_CLOCK, root, {
    journal: openFileJournal(root),
    records: () => [],
  });
  const { event: anchor } = store.append({
    actor: ACTOR,
    key: "anchor",
    kind: "fixture.anchor",
    payload: {},
  });
  for (const id of ["first", "second"]) {
    store.transaction(() => {
      store.append({
        actor: ACTOR,
        key: `msg.sent:${id}`,
        kind: "msg.sent",
        payload: {
          body: BODY,
          bodySha256: sha256(BODY),
          createdAt: anchor.at,
          from: ACTOR.role,
          id,
          intent: "queue",
          links: [],
          to: ACTOR.role,
          worker: null,
        },
      });
      store.append({
        actor: ACTOR,
        key: `msg.closed:${id}`,
        kind: "msg.closed",
        payload: { id, state: "handled" },
      });
      store.append({ actor: ACTOR, key: `event:${id}`, kind: "fixture.event", payload: {} });
    });
  }
  store.close();
  return { anchor, root };
}

function prune(root: string, anchor: StoredEvent): void {
  const qualify: FileCheckpointQualifier = ({ previous, tail }) =>
    prepareGenerationResetCheckpoint(
      tail.events,
      {
        head: tail.events.at(-1)!,
        messageIds: new Set(["first", "second"]),
        registryRevision: 1,
        wakeEventSequences: new Set(),
      },
      anchor,
      previous,
    );
  const custody = "1".repeat(64);
  const { digest } = planFileHistoryPrune(root, qualify, custody);
  applyFileHistoryPrune(root, qualify, { checkBudget: () => {}, custody, planDigest: digest });
}

describe("store open verification", () => {
  it("hashes each journal event once per open, and verify hashes every event again", () => {
    const { root } = fixture();
    vi.clearAllMocks();
    const store = open(root);
    try {
      expect(eventHash).toHaveBeenCalledTimes(store.head().seq);
      vi.mocked(eventHash).mockClear();
      expect(store.verify().events).toBe(7);
      expect(eventHash).toHaveBeenCalledTimes(7);
    } finally {
      store.close();
    }
  });

  it("digests a selected checkpoint once and hashes each entry and tail event once", () => {
    const { anchor, root } = fixture();
    prune(root, anchor);
    const tail = open(root);
    tail.append({ actor: ACTOR, key: "tail", kind: "fixture.event", payload: {} });
    tail.close();
    vi.clearAllMocks();

    const projection = selectedFileCheckpoint(root)!;
    const store = Store.openFileProjection(TEST_CLOCK, root, { ...projection, records: () => [] });
    try {
      const checkpoint = projection.checkpoint!.value as CompactionCheckpoint;
      const reduced = checkpoint.entries.filter(({ reducedDigest }) => reducedDigest);
      expect(reduced).toHaveLength(2);
      const calls = vi.mocked(canonicalJson).mock.calls;
      expect(calls.filter(([value]) => value === checkpoint)).toHaveLength(1);
      for (const { event } of reduced) {
        expect(calls.filter(([value]) => value === event)).toHaveLength(1);
      }
      expect(eventHash).toHaveBeenCalledTimes(store.head().seq - reduced.length);
    } finally {
      store.close();
    }
  });

  it("refuses a tampered event on open and a forged copy on replay", () => {
    const { root } = fixture();
    const verified = open(root);
    const events = verified.events();
    verified.close();
    const forged = events.map((event) =>
      event.key === "event:first" ? { ...event, payload: { edited: true } } : event,
    );
    expect(() => Store.fromEvents(TEST_CLOCK, forged)).toThrow("chain-broken: at seq 4");

    const batches = join(root, "journal", "batches");
    const file = join(batches, readdirSync(batches).sort()[1]!);
    const batch = JSON.parse(readFileSync(file, "utf8")) as { events: StoredEvent[] };
    batch.events[2] = { ...batch.events[2]!, payload: { edited: true } };
    writeFileSync(file, `${canonicalJson(batch)}\n`);
    expect(() => open(root)).toThrow("journal-chain-broken: at seq 4");
  });

  it("checks each companion with one hash and refuses a tampered companion", () => {
    const root = join(mkdtempSync(join(tmpdir(), "store-open-verification-")), "coordination");
    const record = "roles/tester/records/first.json";
    const writer = Store.openFileProjection(TEST_CLOCK, root, {
      journal: openFileJournal(root),
      records: (_index, _previous, events) =>
        events.some(({ key }) => key === "first") ? [{ data: { key: "first" }, path: record }] : [],
    });
    for (const keys of [["first", "second"], ["third"]]) {
      writer.transaction(() => {
        for (const key of keys) {
          writer.append({ actor: ACTOR, key, kind: "fixture.event", payload: {} });
        }
      });
    }
    writer.close();
    vi.clearAllMocks();

    // One hash names each key file and one checks the record; key file bytes compare directly.
    open(root).close();
    expect(vi.mocked(sha256).mock.calls.map(([value]) => value)).toEqual([
      "first",
      "second",
      expect.any(Buffer),
      "third",
    ]);

    const keyFile = join(root, "journal", "keys", `${sha256("second")}.json`);
    for (const file of [keyFile, join(root, record)]) {
      expect(existsSync(file)).toBe(true);
      const original = readFileSync(file);
      writeFileSync(file, Buffer.concat([original, Buffer.from(" ")]));
      expect(() => open(root)).toThrow("journal-record-mismatch");
      writeFileSync(file, original);
    }
    open(root).close();
  });
});
