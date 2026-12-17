import { describe, expect, it } from "vitest";

import { MEMORY, READ_ONLY_CLOCK, Store } from "../../db.ts";
import { canonicalJson, eventHash, sha256 } from "../../eventCodec.ts";
import { type EventInput, GENESIS, type StoredEvent } from "../../types.ts";
import {
  isGenerationResetCheckpoint,
  reduceAtAnchor,
  verifyCompactionCheckpoint,
} from "./checkpoint.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";
import { legacyCheckpoint } from "./testCheckpoint.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-000000000001", role: "sample-kit" };
const RECIPIENT = { nativeId: "00000000-0000-4000-8000-000000000002", role: "sample-game/tech" };
const CLOCK = "2026-11-21T00:00:00.000Z";
const CONTENT = "Historical note with a verified replacement";
const SCOPE = { registryRevision: 7 };

function next({ hash, seq }: Pick<StoredEvent, "hash" | "seq">, input: EventInput): StoredEvent {
  const draft = { ...input, at: input.at ?? CLOCK, prevHash: hash, seq: seq + 1 };
  return { ...draft, hash: eventHash(draft) };
}

function journal() {
  const events: StoredEvent[] = [];
  const append = (input: EventInput) => {
    const event = next(events.at(-1) ?? { hash: GENESIS, seq: 0 }, input);
    events.push(event);
    return event;
  };
  return { append, events };
}

function message(id: string, body = CONTENT): EventInput {
  return {
    actor: SENDER,
    key: `msg.sent:${id}`,
    kind: "msg.sent",
    payload: {
      body,
      bodySha256: sha256(body),
      createdAt: CLOCK,
      from: SENDER.role,
      id,
      intent: "queue",
      links: [{ kind: "work", ref: "sk-0001" }],
      to: RECIPIENT.role,
      worker: null,
    },
  };
}

function session(id: string): EventInput {
  return {
    actor: RECIPIENT,
    key: `session.started:${id}`,
    kind: "session.started",
    payload: {
      cwd: "/synthetic/project",
      harness: "codex",
      nativeId: RECIPIENT.nativeId,
      role: RECIPIENT.role,
      version: "3.4.0",
    },
  };
}

function headOf(events: readonly StoredEvent[]) {
  const { hash, seq } = events.at(-1)!;
  return { hash, seq };
}

/** A closed original, its close, an anchor session and a later open original. */
function compacted(first: EventInput = message("expired")) {
  const { append, events } = journal();
  const original = append(first);
  const close = append({
    actor: RECIPIENT,
    key: "msg.closed:expired",
    kind: "msg.closed",
    payload: { id: "expired", state: "handled" },
  });
  const anchor = append(session("anchor"));
  const open = append(message("open", "Still open"));
  return { anchor, append, close, events, open, original };
}

describe("Coordination Kit 19 checkpoint reader", () => {
  it("accepts a sealed checkpoint and rejects edits, reordering and truncation", () => {
    const { anchor, events, original } = compacted();
    const { checkpoint, receipt } = legacyCheckpoint(events, anchor, new Set([original.seq]));
    const { body: removed, ...identity } = original.payload;
    expect(checkpoint.entries[0]).toEqual({
      event: { ...original, payload: identity },
      reducedDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(canonicalJson(checkpoint)).not.toContain(removed);
    expect(checkpoint.entries.slice(1)).toEqual(events.slice(1).map((event) => ({ event })));
    const reloaded = JSON.parse(canonicalJson(checkpoint)) as unknown;
    expect(verifyCompactionCheckpoint(reloaded, receipt)).toEqual(checkpoint);
    expect(isGenerationResetCheckpoint(checkpoint)).toBe(false);

    const [first, second, ...rest] = checkpoint.entries;
    for (const entries of [
      [{ ...first!, reducedDigest: GENESIS }, second!, ...rest],
      [second!, first!, ...rest],
      [second!, ...rest],
    ]) {
      expect(() => verifyCompactionCheckpoint({ ...checkpoint, entries }, receipt)).toThrow(
        "checkpoint-digest-mismatch",
      );
    }
    for (const value of [null, { ...checkpoint, schema: 1 }, { ...checkpoint, entries: {} }]) {
      expect(() => verifyCompactionCheckpoint(value, receipt)).toThrow(
        "checkpoint-digest-mismatch",
      );
    }
  });

  it("rejects a resealed checkpoint whose head, schema or metadata is inconsistent", () => {
    const sent = message("expired");
    const { anchor, events, original } = compacted({
      ...sent,
      actor: { nativeId: null, role: null },
      key: "msg.imported:expired",
      kind: "msg.imported",
      payload: { ...sent.payload, state: "handled" },
    });
    const archived = legacyCheckpoint(
      events,
      anchor,
      new Set([original.seq]),
      new Set(["expired"]),
    );
    expect(archived.checkpoint.schema).toBe(3);
    expect(archived.checkpoint.entries[0]?.legacyArchive).toEqual({
      completionFingerprints: [],
      provenance: "recipient-closed",
    });
    expect(verifyCompactionCheckpoint(archived.checkpoint, archived.receipt)).toEqual(
      archived.checkpoint,
    );
    const plain = legacyCheckpoint(events, anchor, new Set([original.seq])).checkpoint;
    const [reduced, ...rest] = plain.entries;
    for (const edited of [
      { ...archived.checkpoint, schema: 2 },
      { ...plain, schema: 3 },
      { ...plain, entries: [{ ...reduced!, bodyRetired: true }, ...rest] },
      { ...plain, generationReset: plain.head },
      { ...plain, policyEvidenceDigest: "not-a-digest" },
      { ...plain, head: { hash: GENESIS, seq: plain.head.seq } },
    ]) {
      const resealed = { digest: sha256(canonicalJson(edited)), head: plain.head };
      expect(() => verifyCompactionCheckpoint(edited, resealed)).toThrow(
        "checkpoint-proof-mismatch",
      );
    }
  });

  it("reduces only the approved payload field of each supported kind", () => {
    const { append, events } = journal();
    const anchor = append(session("anchor"));
    const old = append(session("old"));
    const tick = append({
      actor: { nativeId: null, role: "delivery-kit" },
      key: "bus.event:old-tick",
      kind: "bus.event",
      payload: {
        appId: "sample-game",
        at: CLOCK,
        detail: "historical tick prose",
        id: "old-tick",
        key: "2026-11-21T00:00:00Z",
        kind: "runner",
        schema: 1,
        sha: null,
        status: null,
        type: "scheduled-status",
        work: null,
      },
    });
    const { checkpoint } = legacyCheckpoint(events, anchor, new Set([old.seq, tick.seq]));
    const { cwd, ...started } = old.payload;
    expect(cwd).toBe("/synthetic/project");
    expect(checkpoint.entries[1]?.event).toEqual({ ...old, payload: started });
    const { detail, ...kept } = tick.payload;
    expect(checkpoint.entries[2]?.event).toEqual({ ...tick, payload: kept });
    expect(canonicalJson(checkpoint.entries[2])).not.toContain(String(detail));
    expect(checkpoint.entries[0]).toEqual({ event: anchor });
    expect(() => reduceAtAnchor(old, old.seq)).toThrow("checkpoint-anchor-protected");
    expect(() => reduceAtAnchor({ ...old, kind: "msg.closed" }, anchor.seq)).toThrow(
      "checkpoint-reduction-unsupported",
    );
  });

  it("refuses unexpected fields, copied body text and mismatched message identity", () => {
    const first = next({ hash: GENESIS, seq: 0 }, message("expired"));
    const reseal = (payload: StoredEvent["payload"]) =>
      next({ hash: GENESIS, seq: 0 }, { ...message("expired"), payload });
    for (const invalid of [
      reseal({ ...first.payload, note: CONTENT }),
      reseal({ ...first.payload, worker: CONTENT }),
      reseal({ ...first.payload, bodySha256: sha256("different body") }),
      reseal({
        ...first.payload,
        links: [
          { kind: "work", ref: "sk-0001" },
          { kind: "work", ref: "sk-0001" },
        ],
      }),
      reseal({ ...first.payload, intent: "broadcast" }),
    ]) {
      expect(() => reduceAtAnchor(invalid, 0)).toThrow("checkpoint-payload-unqualified");
    }
    // Coordination Kit 20 sends record no intent or worker.
    const current = Object.fromEntries(
      Object.entries(first.payload).filter(([key]) => key !== "intent" && key !== "worker"),
    );
    expect(reduceAtAnchor(reseal(current), 0).event.payload).not.toHaveProperty("body");
  });

  it("seals a generation reset onto a Coordination Kit 19 predecessor and checks its tail", () => {
    const sent = message("expired");
    const { anchor, events, original } = compacted({
      ...sent,
      actor: { nativeId: null, role: null },
      key: "msg.imported:expired",
      kind: "msg.imported",
      payload: { ...sent.payload, state: "handled" },
    });
    const prior = legacyCheckpoint(events, anchor, new Set([original.seq]), new Set(["expired"]));
    const previous = { checkpoint: prior.checkpoint, selection: { ...prior.receipt, id: "ck19" } };
    const scope = {
      head: prior.checkpoint.head,
      messageIds: new Set<string>(),
      registryRevision: SCOPE.registryRevision,
      wakeEventSequences: new Set<number>(),
    };
    const reset = prepareGenerationResetCheckpoint([], scope, undefined, previous);
    expect(reset.checkpoint).toMatchObject({ predecessor: previous.selection, schema: 4 });
    expect(reset.checkpoint.anchor).toEqual(prior.checkpoint.anchor);
    // The inherited archive commitment stays, with its body now recorded as retired.
    expect(reset.checkpoint.entries[0]).toEqual({
      ...prior.checkpoint.entries[0],
      bodyRetired: true,
    });
    expect(reset.checkpoint.entries.slice(1)).toEqual(prior.checkpoint.entries.slice(1));
    expect(verifyCompactionCheckpoint(reset.checkpoint, reset.receipt)).toEqual(reset.checkpoint);

    const later = next(prior.checkpoint.head, session("later"));
    const chained = prepareGenerationResetCheckpoint(
      [later],
      { ...scope, head: { hash: later.hash, seq: later.seq } },
      undefined,
      previous,
    );
    expect(chained.checkpoint.entries.at(-1)).toEqual({ event: later });
    for (const tail of [
      // A key the checkpoint already holds.
      next(prior.checkpoint.head, session("anchor")),
      // A gap after the checkpoint head.
      next(
        { hash: prior.checkpoint.head.hash, seq: prior.checkpoint.head.seq + 1 },
        session("gap"),
      ),
    ]) {
      expect(() =>
        prepareGenerationResetCheckpoint(
          [tail],
          { ...scope, head: { hash: tail.hash, seq: tail.seq } },
          undefined,
          previous,
        ),
      ).toThrow("checkpoint-source-chain");
    }
    expect(() =>
      prepareGenerationResetCheckpoint([], scope, { hash: GENESIS, seq: anchor.seq }, previous),
    ).toThrow("checkpoint-anchor-mismatch");
  });
});

describe("filesystem message generation reset", () => {
  it("keeps exact chain positions and retires only qualified closed bodies and obsolete wakes", () => {
    const { append, events } = journal();
    const anchor = append(session("anchor"));
    const outbound = message("closed");
    const original = append({
      ...outbound,
      actor: { nativeId: null, role: null },
      key: "msg.imported:closed",
      kind: "msg.imported",
      payload: {
        ...outbound.payload,
        body: `COMPLETE ${"1".repeat(40)}`,
        bodySha256: sha256(`COMPLETE ${"1".repeat(40)}`),
        state: "handled",
      },
    });
    const obsolete = append({
      actor: RECIPIENT,
      key: "wake.claimed:obsolete",
      kind: "wake.claimed",
      payload: { messages: ["closed"], role: RECIPIENT.role, wake: "obsolete" },
    });
    const active = append(message("unread"));
    const keep = append({
      actor: RECIPIENT,
      key: "wake.claimed:active",
      kind: "wake.claimed",
      payload: { messages: ["unread"], role: RECIPIENT.role, wake: "active" },
    });
    const approval = append({
      actor: RECIPIENT,
      key: "request.imported:keep",
      kind: "request.imported",
      payload: { id: "keep", owner: RECIPIENT.role },
    });
    const reset = {
      head: { hash: approval.hash, seq: approval.seq },
      messageIds: new Set(["closed"]),
      registryRevision: SCOPE.registryRevision,
      wakeEventSequences: new Set([obsolete.seq]),
    };
    const { checkpoint, receipt } = prepareGenerationResetCheckpoint(events, reset);
    const { body, ...identity } = original.payload;
    expect(isGenerationResetCheckpoint(checkpoint)).toBe(true);
    expect(
      checkpoint.entries.map(({ event: { hash, key, prevHash, seq } }) => ({
        hash,
        key,
        prevHash,
        seq,
      })),
    ).toEqual(events.map(({ hash, key, prevHash, seq }) => ({ hash, key, prevHash, seq })));
    expect(checkpoint.entries[original.seq - 1]).toMatchObject({
      bodyRetired: true,
      event: { ...original, payload: identity },
      legacyArchive: { completionFingerprints: [expect.stringMatching(/^[a-f0-9]{64}$/)] },
    });
    expect(checkpoint.entries[obsolete.seq - 1]).toMatchObject({
      event: { ...obsolete, payload: {} },
      transportRetired: true,
    });
    expect(canonicalJson(checkpoint)).not.toContain(body);
    for (const event of [anchor, active, keep, approval]) {
      expect(checkpoint.entries[event.seq - 1]).toEqual({ event });
    }
    expect(verifyCompactionCheckpoint(checkpoint, receipt)).toEqual(checkpoint);

    for (const invalid of [
      { ...reset, messageIds: new Set(["unread"]) },
      { ...reset, wakeEventSequences: new Set([active.seq]) },
      { ...reset, wakeEventSequences: new Set([approval.seq]) },
    ]) {
      expect(() => prepareGenerationResetCheckpoint(events, invalid)).toThrow(
        "checkpoint-reset-selection-unqualified",
      );
    }
    expect(() =>
      prepareGenerationResetCheckpoint(events, { ...reset, head: { hash: GENESIS, seq: 1 } }),
    ).toThrow("checkpoint-evidence-mismatch");
    for (const edited of [
      { ...checkpoint, generationReset: { hash: approval.hash, seq: keep.seq } },
      { ...checkpoint, schema: 3 },
    ]) {
      const forgery = { ...receipt, digest: sha256(canonicalJson(edited)) };
      expect(() => verifyCompactionCheckpoint(edited, forgery)).toThrow(
        "checkpoint-proof-mismatch",
      );
    }
  });

  it("repeats a reset without changing prior retirements or dropping unread originals", () => {
    const { append, events } = journal();
    append(session("anchor"));
    const sha = "2".repeat(40);
    const sent = message("old-complete", `COMPLETE ${sha}`);
    const archived = append({
      ...sent,
      actor: { nativeId: null, role: null },
      key: "msg.imported:old-complete",
      kind: "msg.imported",
      payload: { ...sent.payload, state: "handled" },
    });
    const wake = (id: string, message: string) =>
      append({
        actor: RECIPIENT,
        key: `wake.claimed:${id}`,
        kind: "wake.claimed",
        payload: { messages: [message], role: RECIPIENT.role, wake: id },
      });
    const oldWake = wake("old-wake", "old-complete");
    const later = append(message("later"));
    const reset = (messageIds: readonly string[], wakeEventSequences: readonly number[]) => ({
      head: headOf(events),
      messageIds: new Set(messageIds),
      registryRevision: SCOPE.registryRevision,
      wakeEventSequences: new Set(wakeEventSequences),
    });
    const first = prepareGenerationResetCheckpoint(events, reset(["old-complete"], [oldWake.seq]));
    const previous = { checkpoint: first.checkpoint, selection: { ...first.receipt, id: "first" } };
    const laterWake = wake("later-wake", "later");
    append({
      actor: RECIPIENT,
      key: "msg.closed:later",
      kind: "msg.closed",
      payload: { id: "later", state: "handled" },
    });
    const unread = append(message("unread", "Please keep this original"));
    const tail = events.slice(first.checkpoint.head.seq);
    const evidence = reset(["later"], [laterWake.seq]);
    const second = prepareGenerationResetCheckpoint(tail, evidence, undefined, previous);
    expect(second.checkpoint.generationReset).toEqual(evidence.head);
    expect(isGenerationResetCheckpoint(second.checkpoint)).toBe(true);
    expect(second.checkpoint.predecessor).toEqual(previous.selection);
    for (const event of [archived, oldWake]) {
      expect(second.checkpoint.entries[event.seq - 1]).toEqual(
        first.checkpoint.entries[event.seq - 1],
      );
    }
    expect(second.checkpoint.entries[later.seq - 1]?.bodyRetired).toBe(true);
    expect(second.checkpoint.entries[laterWake.seq - 1]?.transportRetired).toBe(true);
    expect(second.checkpoint.entries[unread.seq - 1]).toEqual({ event: unread });
    const store = Store.openFileProjection(READ_ONLY_CLOCK, MEMORY, {
      checkpoint: { receipt: second.receipt, value: second.checkpoint },
      journal: {
        events: () => [],
        withWriter: () => {
          throw new Error("Unexpected write");
        },
      },
      records: () => [],
    });
    try {
      expect(store.archivedLegacyCompletion(RECIPIENT.role, sha)).toEqual({
        id: "old-complete",
        seq: archived.seq,
      });
      expect(store.generationResetHead()).toEqual(evidence.head);
      expect(store.index.rows("wakes")).toEqual([]);
      expect(store.index.get("messages", ["unread"])).toMatchObject({
        body: unread.payload.body,
        state: "sent",
      });
      expect(store.index.get("wake_state", [RECIPIENT.role])).toMatchObject({
        outstanding: null,
        pending: 1,
      });
    } finally {
      store.close();
    }
  });
});
