import { describe, expect, it } from "vitest";

import { MEMORY, READ_ONLY_CLOCK, Store } from "../../db.ts";
import { canonicalJson, eventHash, sha256 } from "../../eventCodec.ts";
import { type EventInput, GENESIS, type StoredEvent } from "../../types.ts";
import { isGenerationResetCheckpoint, verifyCompactionCheckpoint } from "./checkpoint.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";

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
