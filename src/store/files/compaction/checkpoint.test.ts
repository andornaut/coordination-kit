import { describe, expect, it } from "vitest";

import { MEMORY, READ_ONLY_CLOCK, Store } from "../../db.ts";
import { canonicalJson, eventHash, sha256 } from "../../eventCodec.ts";
import { type EventInput, GENESIS, type StoredEvent } from "../../types.ts";
import {
  isGenerationResetCheckpoint,
  prepareCompactionCheckpoint,
  verifyCompactionCheckpoint,
  verifyCompactionSource,
} from "./checkpoint.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";
import type { CompactionScope } from "./plan.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-000000000001", role: "sample-kit" };
const RECIPIENT = { nativeId: "00000000-0000-4000-8000-000000000002", role: "sample-game/tech" };
const CLOCK = "2026-11-21T00:00:00.000Z";
const CONTENT = "Historical note with a verified replacement";
const SCOPE = {
  registeredGames: new Set(["sample-game"]),
  registeredRoles: new Set([SENDER.role, RECIPIENT.role]),
  registryRevision: 7,
};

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

function messages(first: EventInput = message("expired"), closeFirst = true) {
  const { append, events } = journal();
  const original = append(first);
  const close = (id: string) =>
    append({
      actor: RECIPIENT,
      key: `msg.closed:${id}`,
      kind: "msg.closed",
      payload: { id, state: "handled" },
    });
  const anchor = closeFirst ? close("expired") : append(session("anchor"));
  for (let offset = 0; offset < 100; offset += 1) {
    const id = `recent-${offset}`;
    append(message(id, `${id} kept`));
    close(id);
  }
  return { anchor, append, events, original };
}

function scope(
  events: readonly StoredEvent[],
  messageIds: readonly string[] = [],
  routineEventSequences: readonly number[] = [],
): CompactionScope {
  const { hash, seq } = events.at(-1)!;
  return {
    ...SCOPE,
    verifiedEvidence: {
      head: { hash, seq },
      messageIds: new Set(messageIds),
      registryRevision: SCOPE.registryRevision,
      routineEventSequences: new Set(routineEventSequences),
    },
  };
}

describe("filesystem compaction checkpoint", () => {
  it("seals reduced contents and preserves all other events and deduplication inputs exactly", () => {
    const { anchor, events, original } = messages();
    const evidence = scope(events, ["expired"]);
    const { checkpoint, receipt } = prepareCompactionCheckpoint(events, evidence, anchor);
    const { body: removed, ...identity } = original.payload;
    const reduced = checkpoint.entries[0]!;
    expect(reduced.reducedDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(reduced.event).toEqual({ ...original, payload: identity });
    expect(canonicalJson(checkpoint)).not.toContain(removed);
    expect(checkpoint.anchor).toEqual({ hash: anchor.hash, seq: anchor.seq });
    expect(checkpoint.entries.slice(1)).toEqual(events.slice(1).map((event) => ({ event })));

    const reloaded = JSON.parse(canonicalJson(checkpoint)) as unknown;
    expect(verifyCompactionSource(reloaded, receipt, events, evidence, anchor)).toEqual(checkpoint);
    expect(verifyCompactionCheckpoint(reloaded, receipt)).toEqual(checkpoint);
  });

  it("chains a checkpoint onto its predecessor and verifies the appended tail", () => {
    const { anchor, events } = messages();
    const evidence = scope(events, ["expired"]);
    const { checkpoint, receipt } = prepareCompactionCheckpoint(events, evidence, anchor);
    const previous = { checkpoint, selection: { ...receipt, id: "checkpoint-1" } };
    // One more closed message makes recent-0 the oldest beyond the 100 kept.
    const sent = next(checkpoint.head, message("recent-100", "recent-100 kept"));
    const closed = next(sent, {
      actor: RECIPIENT,
      key: "msg.closed:recent-100",
      kind: "msg.closed",
      payload: { id: "recent-100", state: "handled" },
    });
    const chained = prepareCompactionCheckpoint(
      [sent, closed],
      scope([...events, sent, closed], ["recent-0"]),
      undefined,
      previous,
    );
    expect(chained.checkpoint.head).toEqual({ hash: closed.hash, seq: closed.seq });
    expect(chained.checkpoint.predecessor).toEqual(previous.selection);
    expect(chained.checkpoint.entries.slice(0, 2)).toEqual(checkpoint.entries.slice(0, 2));
    for (const tail of [
      // A key the checkpoint already holds.
      next(checkpoint.head, message("expired")),
      // A gap after the checkpoint head.
      next({ hash: checkpoint.head.hash, seq: checkpoint.head.seq + 1 }, session("skip")),
    ]) {
      expect(() => prepareCompactionCheckpoint([tail], evidence, undefined, previous)).toThrow(
        "checkpoint-source-chain",
      );
    }
  });

  it("reduces only the approved routine payload fields", () => {
    const { append, events } = journal();
    const anchor = append(session("anchor"));
    const old = append(session("old"));
    const tick: EventInput = {
      actor: { nativeId: null, role: "delivery-kit" },
      key: "bus.event:old-tick",
      kind: "bus.event",
      payload: {
        at: CLOCK,
        detail: "historical tick prose",
        appId: "sample-game",
        id: "old-tick",
        key: "2026-11-21T00:00:00Z",
        kind: "runner",
        schema: 1,
        sha: null,
        status: null,
        type: "scheduled-status",
        work: null,
      },
    };
    const oldTick = append(tick);
    for (let index = 0; index < 100; index += 1) {
      append(session(`kept-${index}`));
      append({
        ...tick,
        key: `bus.event:kept-${index}`,
        payload: { ...tick.payload, detail: null, id: `kept-${index}`, key: `slot-${index}` },
      });
    }
    const { checkpoint } = prepareCompactionCheckpoint(
      events,
      scope(events, [], [old.seq, oldTick.seq]),
      anchor,
    );
    expect(checkpoint.entries[1]?.event.payload).not.toHaveProperty("cwd");
    const { detail, ...kept } = oldTick.payload;
    expect(checkpoint.entries[2]?.event).toEqual({ ...oldTick, payload: kept });
    expect(canonicalJson(checkpoint.entries[2])).not.toContain(detail);
    expect(checkpoint.entries[0]).toEqual({ event: anchor });
    expect(checkpoint.entries.at(-1)).toEqual({ event: events.at(-1) });
  });

  it("rejects unqualified, missing, overlapping and protected selectors", () => {
    const { anchor, append, events, original } = messages();
    expect(() => prepareCompactionCheckpoint(events, scope(events, ["expired"]))).toThrow(
      "checkpoint-anchor-protected",
    );
    expect(() => prepareCompactionCheckpoint(events, scope(events, ["expired"]), original)).toThrow(
      "checkpoint-anchor-protected",
    );
    expect(() =>
      prepareCompactionCheckpoint(events, scope(events, ["expired"]), { ...anchor, hash: GENESIS }),
    ).toThrow("checkpoint-anchor-mismatch");
    for (const invalid of [
      scope(events, ["missing"]),
      scope(events, ["recent-0"]),
      scope(events, ["expired"], [original.seq]),
    ]) {
      expect(() => prepareCompactionCheckpoint(events, invalid, anchor)).toThrow(
        "checkpoint-selection-unqualified",
      );
    }

    const dependent = message("open-dependent");
    append({
      ...dependent,
      payload: { ...dependent.payload, links: [{ kind: "message", ref: "expired" }] },
    });
    expect(() => prepareCompactionCheckpoint(events, scope(events, ["expired"]), anchor)).toThrow(
      "checkpoint-selection-unqualified",
    );

    const open = messages(message("expired"), false);
    expect(() =>
      prepareCompactionCheckpoint(open.events, scope(open.events, ["expired"]), open.anchor),
    ).toThrow("checkpoint-selection-unqualified");
  });

  it("refuses unexpected note fields, copied body text and mismatched message identity", () => {
    const first = message("expired");
    for (const invalid of [
      { ...first, payload: { ...first.payload, note: CONTENT } },
      { ...first, payload: { ...first.payload, worker: CONTENT } },
      { ...first, payload: { ...first.payload, bodySha256: sha256("different body") } },
      {
        ...first,
        payload: {
          ...first.payload,
          links: [
            { kind: "work", ref: "sk-0001" },
            { kind: "work", ref: "sk-0001" },
          ],
        },
      },
    ]) {
      const { anchor, events } = messages(invalid);
      expect(() => prepareCompactionCheckpoint(events, scope(events, ["expired"]), anchor)).toThrow(
        "checkpoint-payload-unqualified",
      );
    }
  });

  it("rejects candidate edits, reordering, truncation and changed or duplicate source identities", () => {
    const { anchor, append, events, original } = messages();
    const evidence = scope(events, ["expired"]);
    const { checkpoint, receipt } = prepareCompactionCheckpoint(events, evidence, anchor);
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
    expect(() =>
      verifyCompactionSource(checkpoint, { ...receipt, digest: GENESIS }, events, evidence, anchor),
    ).toThrow("checkpoint-proof-mismatch");
    expect(() => prepareCompactionCheckpoint(events.slice(1), evidence, anchor)).toThrow(
      "checkpoint-source-chain",
    );
    append(session("later"));
    expect(() => verifyCompactionSource(checkpoint, receipt, events, evidence, anchor)).toThrow(
      "checkpoint-evidence-mismatch",
    );
    append({ ...message("different"), key: original.key });
    expect(() => prepareCompactionCheckpoint(events, scope(events, ["expired"]), anchor)).toThrow(
      "checkpoint-source-chain",
    );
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

  it("records retired custody while preserving an inherited archive commitment", () => {
    const sent = message("expired");
    const { anchor, events } = messages({
      ...sent,
      actor: { nativeId: null, role: null },
      key: "msg.imported:expired",
      kind: "msg.imported",
      payload: { ...sent.payload, state: "handled" },
    });
    const { checkpoint, receipt } = prepareCompactionCheckpoint(
      events,
      { ...scope(events, ["expired"]), legacyArchiveMessageIds: new Set(["expired"]) },
      anchor,
    );
    const previous = { checkpoint, selection: { ...receipt, id: "archived" } };
    const reset = prepareGenerationResetCheckpoint(
      [],
      {
        head: checkpoint.head,
        messageIds: new Set<string>(),
        registryRevision: SCOPE.registryRevision,
        wakeEventSequences: new Set<number>(),
      },
      anchor,
      previous,
    );
    expect(reset.checkpoint.entries[0]).toEqual({ ...checkpoint.entries[0], bodyRetired: true });
    expect(reset.checkpoint.entries.slice(1)).toEqual(checkpoint.entries.slice(1));
    expect(verifyCompactionCheckpoint(reset.checkpoint, reset.receipt)).toEqual(reset.checkpoint);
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
      head: scope(events).verifiedEvidence!.head,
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

  it("carries reset metadata through an ordinary same-head compaction without another boundary", () => {
    const { anchor, events } = messages();
    const head = scope(events).verifiedEvidence!.head;
    const { checkpoint, receipt } = prepareGenerationResetCheckpoint(
      events,
      {
        head,
        messageIds: new Set<string>(),
        registryRevision: SCOPE.registryRevision,
        wakeEventSequences: new Set<number>(),
      },
      anchor,
    );
    const previous = { checkpoint, selection: { ...receipt, id: "reset" } };
    const ordinary = prepareCompactionCheckpoint([], scope(events, ["expired"]), anchor, previous);
    expect(ordinary.checkpoint.schema).toBe(4);
    expect(ordinary.checkpoint.generationReset).toEqual(head);
    expect(isGenerationResetCheckpoint(ordinary.checkpoint)).toBe(false);
    expect(verifyCompactionCheckpoint(ordinary.checkpoint, ordinary.receipt)).toEqual(
      ordinary.checkpoint,
    );
  });
});
