import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CLAUDE_COORDINATOR, TEST_CLOCK, TEST_NOW } from "../../core/testFixtures.ts";
import { MEMORY, Store } from "../db.ts";
import { canonicalJson, eventHash, sha256 } from "../eventCodec.ts";
import type { CheckpointEntry, CompactionCheckpoint } from "../files/compaction/checkpoint.ts";
import { readFileCheckpointSource } from "../files/compaction/generationSource.ts";
import { claimedCodexWakeText } from "../messages/wake.ts";
import { GENESIS, type JsonObject, type StoredEvent } from "../types.ts";
import { stageCanonicalCheckpoint } from "./canonicalCheckpoint.ts";
import {
  canonicalRegistry,
  canonicalStatePath,
  convertCanonicalHistory,
} from "./canonicalConversion.ts";

const old = "game-coordinator";
const current = "games-workspace";
const actor = { nativeId: CLAUDE_COORDINATOR, role: old };
function fixture() {
  const events: StoredEvent[] = [];
  function add(
    kind: string,
    payload: JsonObject,
    key = kind,
    caller: StoredEvent["actor"] = actor,
  ) {
    const draft = {
      actor: caller,
      at: TEST_NOW,
      key,
      kind,
      payload,
      prevHash: events.at(-1)?.hash ?? GENESIS,
      seq: events.length + 1,
    };
    const event = { ...draft, hash: eventHash(draft) };
    events.push(event);
    return event;
  }
  return {
    add,
    events,
    convert: () => convertCanonicalHistory({ previous: undefined, tail: { events, records: [] } }),
  };
}
function reset(entries: CheckpointEntry[]) {
  const { hash, seq } = entries.at(-1)!.event;
  const head = { hash, seq };
  const checkpoint: CompactionCheckpoint = {
    schema: 4,
    anchor: { hash: GENESIS, seq: 0 },
    head,
    generationReset: head,
    resetBoundary: true,
    registryRevision: 71,
    entries,
  };
  return {
    checkpoint,
    selection: { id: "sample", head, digest: sha256(canonicalJson(checkpoint)) },
  };
}

describe("detached canonical conversion", () => {
  it("converts a registry draft including all transfers without moving unrelated paths", () => {
    const registry: Parameters<typeof canonicalRegistry>[0] = {
      schema: 1,
      harness: "claude",
      host: { root: ".", nativeProjectId: "demo" },
      revision: 71,
      updatedAt: TEST_NOW,
      roles: {
        [old]: {
          ownership: "active",
          worktree: ".",
          publicName: current,
          conversations: { claude: CLAUDE_COORDINATOR },
        },
      },
      operations: { demo: { busOwner: old } },
      transfers: [1, 2, 3].map((n) => ({
        from: "claude",
        to: "codex",
        phase: "source-held",
        marker: String(n),
        roles: [old, "demo/art"],
        checkpoint: "handoffs/games/demo/art/current.md",
      })),
    };
    const result = canonicalRegistry(registry);
    expect(result.transfers).toEqual(
      registry.transfers.map((row) => ({
        ...row,
        roles: [current, "demo/art"],
        checkpoint: "handoffs/apps/demo/art/current.md",
      })),
    );
    expect(result.roles[current]?.conversations).toEqual(registry.roles[old]?.conversations);
    expect(result.roles[current]).not.toHaveProperty("publicName");
    expect(result.operations.demo?.busOwner).toBe(current);
    expect(registry.roles[old]?.publicName).toBe(current);
    expect(() =>
      canonicalRegistry({ ...registry, roles: { ...registry.roles, ...result.roles } }),
    ).toThrow("conversion-role-collision");
    expect(canonicalStatePath("var/games/demo/bus")).toBe("var/apps/demo/bus");
    expect(canonicalStatePath(".coordination-kit/game-dev/a")).toBe(".coordination-kit/reviews/a");
    expect(canonicalStatePath("var/game-dev/a")).toBe("var/game-dev/a");
  });
  it("rechains structured delivery, review and task references without editing prose", () => {
    const { add, convert, events } = fixture();
    const brief = add("review.brief", {
      game: "demo",
      gameName: "Demo",
      recipient: old,
      counts: { byRole: { [old]: 4 } },
      native: { claudeRoles: [old, "demo/art"] },
      unread: [
        { from: old, to: "demo/art", wake: { blocker: { kind: "registry", id: old, owner: old } } },
      ],
      policyHolds: [
        { scope: "game:demo", policy: { issuer: old, target: { kind: "game", game: "demo" } } },
      ],
    });
    const ready = add("project-task.ready", { owner: old, candidate: { summary: old } });
    add("project-task.ready", { owner: old, revision: ready.hash }, "ready2");
    add("hold.policy-set", { issuer: old, scope: `role:${old}`, approval: old });
    add("bus.event", { gameId: "demo", detail: old });
    add("msg.sent", {
      id: old,
      body: old,
      from: old,
      to: old,
      briefHash: brief.hash,
      bodySha256: brief.hash,
    });
    const before = canonicalJson(events);
    const result = convert();
    expect(convert()).toEqual(result);
    expect(canonicalJson(events)).toBe(before);
    const rows = result.entries.map((e) => e.event);
    expect(rows[0]?.payload).toEqual({
      appId: "demo",
      appName: "Demo",
      recipient: current,
      counts: { byRole: { [current]: 4 } },
      native: { claudeRoles: [current, "demo/art"] },
      unread: [
        {
          from: current,
          to: "demo/art",
          wake: { blocker: { kind: "registry", id: current, owner: current } },
        },
      ],
      policyHolds: [
        { scope: "app:demo", policy: { issuer: current, target: { kind: "app", appId: "demo" } } },
      ],
    });
    expect(rows[1]?.payload).toEqual({
      owner: current,
      candidate: { summary: old },
      revision: ready.hash,
    });
    expect(rows[2]?.payload.revision).toBe(ready.hash);
    expect(rows[3]?.payload).toEqual({ issuer: current, scope: `role:${current}`, approval: old });
    expect(rows[4]?.payload).toEqual({ appId: "demo", detail: old });
    expect(rows[5]?.payload).toEqual({
      id: old,
      body: old,
      from: current,
      to: current,
      briefHash: rows[0]?.hash,
      bodySha256: brief.hash,
    });
    expect(result.citations.map((c) => c.kind)).toEqual([
      "semantic-revision",
      "semantic-revision",
      "review-brief",
      "opaque",
    ]);
    for (const [i, event] of rows.entries()) {
      expect(event.hash).toBe(eventHash(event));
      expect(event.prevHash).toBe(rows[i - 1]?.hash ?? GENESIS);
      expect(result.hashes.get(events[i]!.hash)).toBe(event.hash);
    }
  });
  it("carries reduced message and retired transport evidence through a schema 4 reset and tail replay", () => {
    const { add } = fixture();
    const first = add("session.started", {
      role: old,
      harness: "claude",
      nativeId: CLAUDE_COORDINATOR,
    });
    function reduced(event: StoredEvent, payload: JsonObject): CheckpointEntry {
      const row = { ...event, payload };
      return { event: row, reducedDigest: sha256(canonicalJson(row)) };
    }
    const msg = {
      from: "demo/art",
      to: old,
      intent: "queue",
      links: [],
      createdAt: TEST_NOW,
      bodySha256: sha256("gone"),
    };
    const original = add("msg.imported", { ...msg, id: "m1", body: "gone", state: "handled" });
    const sent = add("msg.sent", { ...msg, id: "m2", body: "gone" });
    const wake = add("wake.claimed", { role: old });
    const entries: CheckpointEntry[] = [
      { event: first },
      {
        ...reduced(original, { ...msg, id: "m1", state: "handled" }),
        bodyRetired: true,
        legacyArchive: { provenance: "import-only", completionFingerprints: [sha256("proof")] },
      },
      { ...reduced(sent, { ...msg, id: "m2" }), bodyRetired: true },
      { ...reduced(wake, {}), transportRetired: true },
    ];
    const tail = add(
      "session.started",
      { role: old, nativeId: CLAUDE_COORDINATOR, harness: "claude" },
      "tail",
    );
    const convert = () =>
      convertCanonicalHistory({ previous: reset(entries), tail: { events: [tail], records: [] } });
    const result = convert();
    expect(result.entries[1]!.legacyArchive).toEqual(entries[1]!.legacyArchive);
    expect(result.entries[1]!.reducedDigest).not.toBe(entries[1]!.reducedDigest);
    expect(result.entries[1]!.event.hash).toBe(original.hash);
    expect(result.entries[2]!.bodyRetired).toBe(true);
    expect(result.entries[3]!.transportRetired).toBe(true);
    const { checkpoint, selection } = reset(result.entries);
    const store = Store.openFileProjection(TEST_CLOCK, MEMORY, {
      checkpoint: { receipt: selection, value: checkpoint },
      journal: {
        events: () => [],
        withWriter: () => {
          throw new Error("read only");
        },
      },
      records: () => [],
    });
    try {
      expect(store.verify().head).toEqual(result.head);
      expect(store.compactedEventSequences()).toEqual(new Set([2, 3, 4]));
      expect(store.index.rows("wake_state").some((row) => row.role === old)).toBe(false);
    } finally {
      store.close();
    }
    const archive = entries[1]!;
    entries[1] = {
      ...archive,
      legacyArchive: { provenance: "import-only", completionFingerprints: ["bad"] },
    };
    expect(convert).toThrow("conversion-archive");
    entries[1] = { ...archive, reducedDigest: GENESIS };
    expect(convert).toThrow("conversion-reduced-digest");
  });
  it("retains non-retired reductions and an authenticated sent archive without inventing message bodies", () => {
    const { add } = fixture();
    const entries: CheckpointEntry[] = [];
    for (const id of ["first", "second"]) {
      const payload = { id, from: "demo/art", to: old, bodySha256: sha256(id) };
      const original = add("msg.sent", { ...payload, body: id }, `msg.sent:${id}`);
      const event = { ...original, payload };
      entries.push({
        event,
        reducedDigest: sha256(canonicalJson(event)),
        ...(id === "first"
          ? {
              bodyRetired: true,
              legacyArchive: { completionFingerprints: [], provenance: "recipient-closed" },
            }
          : {}),
      });
      entries.push({ event: add("msg.closed", { id, state: "handled" }, `msg.closed:${id}`) });
    }
    const result = convertCanonicalHistory({
      previous: reset(entries),
      tail: { events: [], records: [] },
    });
    expect(result.entries[0]?.legacyArchive).toEqual(entries[0]?.legacyArchive);
    expect(result.entries[2]).not.toHaveProperty("bodyRetired");
    expect(result.entries[2]?.event.payload).not.toHaveProperty("body");
    expect(result.entries[2]?.event.payload.to).toBe(current);
    const close = { ...entries[1]!.event, actor: { ...actor, role: current } };
    const forged = [entries[0]!, { event: { ...close, hash: eventHash(close) } }];
    expect(() =>
      convertCanonicalHistory({ previous: reset(forged), tail: { events: [], records: [] } }),
    ).toThrow("conversion-archive-closure");
  });
  it("preserves exact notice text, and changes only the role component of derived keys", () => {
    const { add, convert } = fixture();
    const wake = CLAUDE_COORDINATOR;
    const claim = add(
      "wake.claimed",
      { role: old, wake, harness: "codex", textFormat: "action-address-v1", noticeRole: current },
      `wake.claimed:${wake}`,
      { nativeId: null, role: null },
    );
    const hold = `handoff-demo-${old}`;
    add("handoff.ready", { role: old, id: "demo", hold }, `handoff.ready:demo:${old}`);
    add("hold.set", { role: old, id: hold, scope: "role" }, `hold.set:${hold}`);
    add("hold.released", { id: hold, handoff: "demo" }, `hold.released:${hold}`);
    const { entries } = convert();
    expect(claimedCodexWakeText(entries[0]!.event)).toBe(claimedCodexWakeText(claim));
    expect(entries.slice(1).map((e) => e.event.key)).toEqual([
      "handoff.ready:demo:games-workspace",
      "hold.set:handoff-demo-games-workspace",
      "hold.released:handoff-demo-games-workspace",
    ]);
  });
  it("refuses collisions and corrupt source history", () => {
    const { add, convert, events } = fixture();
    const row = add("bus.event", { game: "a", appId: "b" });
    expect(convert).toThrow("conversion-field-collision");
    events[0] = { ...row, hash: GENESIS };
    expect(convert).toThrow("conversion-source-hash");
  });
});

it("reopens a staged canonical checkpoint without the predecessor journal", () => {
  const { add, events } = fixture();
  add("store.migrated", {}, "bootstrap");
  const historical = add("session.started", { cwd: "/detached", role: old });
  const recent = add("session.started", { cwd: "/detached", role: old }, "recent");
  const previous = reset([events[0]!, historical].map((event) => ({ event })));
  const source = { archives: [], events, previous, tail: { events: [recent], records: [] } };
  const converted = convertCanonicalHistory(source);
  const scratch = mkdtempSync(join(tmpdir(), "ck-canonical-checkpoint-"));
  try {
    const destination = join(scratch, "target");
    const selection = stageCanonicalCheckpoint(destination, source, converted, 72);
    const readback = readFileCheckpointSource(destination);
    expect(readback.previous?.selection).toEqual(selection);
    expect(readback.previous?.checkpoint.generationReset?.seq).toBe(historical.seq);
    expect(readback.events).toEqual(converted.entries.map(({ event }) => event));
    expect(readback.archives).toEqual([]);
    expect(() => stageCanonicalCheckpoint(destination, source, converted, 72)).toThrow();
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
