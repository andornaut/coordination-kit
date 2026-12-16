import { describe, expect, it } from "vitest";

import { eventHash, normalizeLinks, sha256 } from "../../eventCodec.ts";
import { derivedId } from "../../messages/notices.ts";
import { DELIVERY_KIT_ACTOR } from "../../sessions/identity.ts";
import { GENESIS, type JsonObject, type MessageLink, type StoredEvent } from "../../types.ts";
import { type CheckpointHead, prepareCompactionCheckpoint } from "./checkpoint.ts";
import { qualifyClosedHistory } from "./closedHistory.ts";
import { verifyClosedHistoryReplay } from "./closedHistoryReplay.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-000000000001", role: "sample-kit" };
const RECIPIENT = { nativeId: "00000000-0000-4000-8000-000000000002", role: "sample-app/tech" };
const IMPORTER = { nativeId: null, role: "system" };
const SCOPE = {
  registeredGames: new Set(["sample-app"]),
  registeredRoles: new Set([SENDER.role, RECIPIENT.role]),
  registryRevision: 9,
};
const AT = "2026-11-20T00:00:00.000Z";
const BODY = "Synthetic message contents excluded from receipts.";

function fixture() {
  const events: StoredEvent[] = [];
  const head = () => events.at(-1) ?? { hash: GENESIS, seq: 0 };
  const append = (
    kind: string,
    actor: StoredEvent["actor"],
    payload: JsonObject,
    key = `${kind}:${events.length + 1}`,
  ) => {
    const seq = events.length + 1;
    const draft = {
      actor,
      at: AT,
      key,
      kind,
      payload,
      prevHash: head().hash,
      seq,
    };
    const event = { ...draft, hash: eventHash(draft) };
    events.push(event);
    return event;
  };
  const send = (
    id: string,
    links: readonly MessageLink[] = [],
    extra: JsonObject = {},
    actor: StoredEvent["actor"] = SENDER,
  ) =>
    append(
      "msg.sent",
      actor,
      {
        body: BODY,
        bodySha256: sha256(BODY),
        createdAt: AT,
        from: actor.role,
        id,
        intent: "queue",
        links: normalizeLinks(links).map(({ kind, ref }) => ({ kind, ref })),
        to: RECIPIENT.role,
        worker: null,
        ...extra,
      },
      `msg.sent:${id}`,
    );
  const close = (id: string, extra: JsonObject = {}) =>
    append("msg.closed", RECIPIENT, { id, state: "handled", ...extra }, `msg.closed:${id}`);
  const collect = (ids: string[], actor: StoredEvent["actor"] = RECIPIENT) =>
    append(
      "inbox.read",
      actor,
      { delivered: ids, role: RECIPIENT.role },
      `inbox.read:${RECIPIENT.role}:${head().seq}`,
    );
  const closed = (id: string, links: readonly MessageLink[] = [], extra: JsonObject = {}) => {
    const original = send(id, links, extra);
    close(id);
    return original;
  };
  const window = () => {
    for (let offset = 0; offset < 100; offset += 1) {
      closed(`recent-${offset}`);
    }
  };
  const source = () => ({
    archives: [],
    events,
    previous: undefined,
    tail: { events, records: [] },
  });
  return { append, close, closed, collect, events, head, send, source, window };
}

function selectedScope(head: CheckpointHead, ids: readonly string[]) {
  return {
    ...SCOPE,
    verifiedEvidence: {
      head,
      messageIds: new Set(ids),
      registryRevision: SCOPE.registryRevision,
      routineEventSequences: new Set<number>(),
    },
  };
}

/** Capture one independently verified predecessor. Later appends remain in the source tail. */
function archive(events: readonly StoredEvent[], anchor: CheckpointHead, ids: readonly string[]) {
  const head = events.at(-1)!;
  const { checkpoint, receipt } = prepareCompactionCheckpoint(
    events,
    selectedScope(head, ids),
    anchor,
  );
  const previous = { checkpoint, selection: { ...receipt, id: "fixture-previous" } };
  const prefix = checkpoint.entries.map(({ event }) => event);
  return () => {
    const tail = events.slice(head.seq);
    return {
      archives: [],
      events: [...prefix, ...tail],
      previous,
      tail: { events: tail, records: [] },
    };
  };
}

describe("zero closed message history", () => {
  const scope = {
    ...SCOPE,
    messageWindow: 0,
    registeredRoles: new Set([...SCOPE.registeredRoles, DELIVERY_KIT_ACTOR.role!]),
  };

  it("keeps an open source edge and an unresolved request rooted during exact archival", () => {
    const { append, close, send, source } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const ids = [
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
      "00000000-0000-4000-8000-000000000005",
    ];
    const [linked, requested, standalone] = ids;
    for (const id of ids) {
      append(
        "msg.imported",
        IMPORTER,
        {
          body: BODY,
          bodySha256: sha256(BODY),
          from: SENDER.role,
          id,
          intent: "queue",
          legacy: { source: "transport", state: "handled" },
          links: [],
          state: "handled",
          to: RECIPIENT.role,
        },
        `msg.imported:${id}`,
      );
    }
    send("live-source-link", [{ kind: "source", ref: linked! }]);
    append(
      "request.imported",
      SENDER,
      {
        id: "req-1",
        owner: RECIPIENT.role,
        question: null,
        source: { reference: `message:${requested}` },
      },
      "request.imported:req-1",
    );
    const archiveScope = { ...SCOPE, legacyArchiveMessageIds: new Set(ids) };
    const cohort = new Map(ids.map((id) => [id, { legacyArchive: true as const }]));
    expect(qualifyClosedHistory(source(), archiveScope, anchor, cohort)).toMatchObject({
      excluded: [
        expect.objectContaining({ id: linked, reason: "open-message-reference" }),
        expect.objectContaining({ id: requested, reason: "canonical-message-reference" }),
      ],
      selected: [standalone],
    });
    append(
      "request.closed",
      RECIPIENT,
      { id: "req-1", reason: "Verified." },
      "request.closed:req-1",
    );
    close("live-source-link");
    const archived = qualifyClosedHistory(source(), archiveScope, anchor, cohort);
    expect(archived.selected).toEqual([requested, standalone]);
    expect(archived.excluded).toEqual([
      expect.objectContaining({ id: linked, reason: "protected-message-reference" }),
    ]);
  });

  it("excepts only audited historical review and decision references with a closed request", () => {
    const { append, events, source } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const id = "00000000-0000-4000-8000-000000000003";
    append(
      "msg.imported",
      IMPORTER,
      {
        body: BODY,
        bodySha256: sha256(BODY),
        createdAt: AT,
        from: SENDER.role,
        id,
        intent: "queue",
        legacy: { source: "transport", state: "handled" },
        links: [],
        state: "handled",
        to: RECIPIENT.role,
        worker: null,
      },
      `msg.imported:${id}`,
    );
    const review = append("review.brief", DELIVERY_KIT_ACTOR, { open: [id] });
    const prompt = append("msg.decision", RECIPIENT, { id, status: "pending" });
    const reply = append("msg.decision", RECIPIENT, { id, status: "declined" });
    append(
      "request.imported",
      SENDER,
      {
        id: "req-1",
        owner: RECIPIENT.role,
        question: null,
        source: { reference: `message:${id}` },
      },
      "request.imported:req-1",
    );
    const archiveScope = { ...SCOPE, legacyArchiveMessageIds: new Set([id]) };
    const cohort = new Map([
      [
        id,
        {
          archiveDecline: { promptSeq: prompt.seq, replySeq: reply.seq },
          archiveReviewOpen: [{ index: 0, seq: review.seq }],
          legacyArchive: true as const,
        },
      ],
    ]);
    expect(qualifyClosedHistory(source(), archiveScope, anchor, cohort).selected).toEqual([]);
    append(
      "request.closed",
      RECIPIENT,
      { id: "req-1", reason: "Verified." },
      "request.closed:req-1",
    );
    expect(qualifyClosedHistory(source(), archiveScope, anchor, cohort).selected).toEqual([id]);
    append("review.brief", DELIVERY_KIT_ACTOR, { exceptions: [{ id }], open: [] });
    expect(qualifyClosedHistory(source(), archiveScope, anchor, cohort).excluded).toEqual([
      expect.objectContaining({ id, reason: "canonical-message-reference" }),
    ]);
    events.pop();
    append("msg.decision", RECIPIENT, { id: "other-decision", scope: id });
    expect(qualifyClosedHistory(source(), archiveScope, anchor, cohort).excluded).toEqual([
      expect.objectContaining({ id, reason: "canonical-message-reference" }),
    ]);
  });

  it("uses exact recipient collection or generated review records and keeps replay equivalent", () => {
    const { append, close, closed, collect, events, send, source } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const direct = send("collected");
    collect(["collected"]);
    close("collected");
    const uncollected = send("wrong-actor-collected");
    collect(["wrong-actor-collected"], SENDER);
    close("wrong-actor-collected");
    const unbound = send("unbound-sender", [], {}, { nativeId: null, role: SENDER.role });
    collect(["unbound-sender"]);
    close("unbound-sender");
    const review = (slot: number, verified: boolean) => {
      const id = derivedId("review-brief", "sample-app", slot);
      const original = send(id, [], {}, DELIVERY_KIT_ACTOR);
      const record = append(
        "review.brief",
        DELIVERY_KIT_ACTOR,
        {
          counts: {},
          exceptions: [],
          appId: "sample-app",
          messageId: id,
          open: [],
          recipient: verified ? RECIPIENT.role : SENDER.role,
          result: { status: "delivered" },
          slot,
        },
        `review.brief:sample-app:${slot}`,
      );
      close(id);
      return { id, original, record };
    };
    const brief = review(1, true);
    const unrelated = review(2, false);
    const lateWake = send("late-wake");
    collect(["late-wake"]);
    close("late-wake");
    append("wake.claimed", RECIPIENT, {
      count: 1,
      harness: "codex",
      messages: ["late-wake"],
      role: RECIPIENT.role,
      wake: "late-wake-attempt",
    });
    closed("unread");

    const result = qualifyClosedHistory(source(), scope, anchor);
    expect(result.window).toBe(0);
    expect(result.selected).toEqual(["collected", brief.id]);
    expect(result.excluded).toEqual([
      { id: "wrong-actor-collected", reason: "collection-unverified", seq: uncollected.seq },
      { id: "unbound-sender", reason: "message-lifecycle-unverified", seq: unbound.seq },
      {
        id: unrelated.id,
        reason: "operational-body-reference",
        seq: unrelated.original.seq,
      },
      { id: "late-wake", reason: "delivery-unresolved", seq: lateWake.seq },
      expect.objectContaining({ id: "unread", reason: "collection-unverified" }),
    ]);
    expect(qualifyClosedHistory(source(), SCOPE, anchor).selected).toEqual([]);
    const { checkpoint, receipt } = prepareCompactionCheckpoint(
      events,
      {
        ...selectedScope(result.head, result.selected),
        messageWindow: 0,
        registeredRoles: scope.registeredRoles,
      },
      anchor,
    );
    expect(checkpoint.entries[direct.seq - 1]?.event.payload.body).toBeUndefined();
    expect(checkpoint.entries[brief.original.seq - 1]?.event.payload.body).toBeUndefined();
    expect(checkpoint.entries[brief.record.seq - 1]?.event).toEqual(brief.record);
    expect(verifyClosedHistoryReplay(source(), checkpoint, receipt, result.selected)).toMatchObject(
      {
        removedBodies: 2,
        stateEquivalent: true,
      },
    );
  });

  it("uses canonical sender authorization without substituting for collection or runner proof", () => {
    const { append, close, collect, send, source } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const worker = { ...SENDER, worker: "worker-label" };
    send("worker-notice", [], { worker: worker.worker }, worker);
    send("earlier-runner-notice", [], {}, DELIVERY_KIT_ACTOR);
    const unread = send("unread-runner-notice", [], {}, DELIVERY_KIT_ACTOR);
    const wrongCollector = send("worker-collected", [], {}, DELIVERY_KIT_ACTOR);
    const imported = append(
      "msg.imported",
      SENDER,
      { from: SENDER.role, id: "imported", state: "sent", to: RECIPIENT.role },
      "msg.imported:imported",
    );
    const eventId = "0".repeat(64);
    const malformedId = derivedId("bus-event", eventId);
    const malformed = send(malformedId, [{ kind: "event", ref: eventId }], {}, DELIVERY_KIT_ACTOR);
    const predecessor = send("predecessor");
    collect(["worker-collected"], { ...RECIPIENT, worker: "worker-label" });
    const collected = ["worker-notice", "earlier-runner-notice", "imported", malformedId];
    collect(collected);
    for (const id of [...collected, "unread-runner-notice", "worker-collected"]) {
      close(id);
    }
    close("predecessor", { state: "superseded", supersededBy: malformedId });
    const result = qualifyClosedHistory(source(), scope, anchor);
    expect(result.selected).toEqual(["worker-notice", "earlier-runner-notice"]);
    expect(result.excluded).toEqual([
      { id: "unread-runner-notice", reason: "collection-unverified", seq: unread.seq },
      { id: "worker-collected", reason: "collection-unverified", seq: wrongCollector.seq },
      { id: "imported", reason: "message-lifecycle-unverified", seq: imported.seq },
      { id: malformedId, reason: "operational-body-reference", seq: malformed.seq },
      { id: "predecessor", reason: "supersession-unverified", seq: predecessor.seq },
    ]);
  });

  it("separates an omitted closed original from a live or canonical retention root", () => {
    const { append, close, collect, events, send, source } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const old = send("old", [{ kind: "reply", ref: "verified" }]);
    send("verified");
    send("successor", [], { to: SENDER.role });
    const stuck = send("unknown-successor");
    send("cycle-a");
    send("cycle-b");
    collect(["verified"]);
    close("verified");
    close("old", { state: "superseded", supersededBy: "successor" });
    close("unknown-successor", { state: "superseded", supersededBy: "missing" });
    close("cycle-a", { state: "superseded", supersededBy: "cycle-b" });
    close("cycle-b", { state: "superseded", supersededBy: "cycle-a" });
    const selected = new Map([["verified", {}]]);
    expect(qualifyClosedHistory(source(), scope, anchor, selected).selected).toEqual(["verified"]);
    expect(qualifyClosedHistory(source(), scope, anchor)).toMatchObject({
      excluded: expect.arrayContaining([
        { id: "unknown-successor", reason: "supersession-unverified", seq: stuck.seq },
        expect.objectContaining({ id: "cycle-a", reason: "supersession-unverified" }),
        expect.objectContaining({ id: "cycle-b", reason: "supersession-unverified" }),
      ]),
      selected: ["old", "verified"],
    });

    const head = events.at(-1)!;
    const { checkpoint, receipt } = prepareCompactionCheckpoint(
      events,
      { ...selectedScope(head, ["old"]), messageWindow: 0 },
      anchor,
    );
    const previous = { checkpoint, selection: { ...receipt, id: "fixture-previous" } };
    const reduced = () => ({
      archives: [],
      events: [...checkpoint.entries.map(({ event }) => event), ...events.slice(head.seq)],
      previous,
      tail: { events: events.slice(head.seq), records: [] },
    });
    expect(qualifyClosedHistory(reduced(), scope, anchor)).toMatchObject({
      excluded: expect.arrayContaining([{ id: "old", reason: "already-compacted", seq: old.seq }]),
      selected: ["verified"],
    });
    append("work.evidence", RECIPIENT, { ref: "message:old" });
    expect(qualifyClosedHistory(reduced(), scope, anchor, selected)).toMatchObject({
      excluded: [
        expect.objectContaining({ id: "verified", reason: "protected-message-reference" }),
      ],
      selected: [],
    });
  });

  it("uses exact terminal handoff links while protecting incomplete paths and canonical references", () => {
    const { append, close, collect, send, source } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const addHandoff = (
      id: string,
      proof: "complete" | "cancel" | "open" | "missing-activation" | "wrong-operator",
    ) => {
      const note = `note-${id}`;
      send(note, [{ kind: "handoff", ref: id }]);
      collect([note]);
      close(note);
      append(
        "handoff.opened",
        SENDER,
        { from: "codex", id, roles: [{ from: "codex", role: RECIPIENT.role }], to: "claude" },
        `handoff.opened:${id}`,
      );
      const stage = (from: string, state: string, actor: StoredEvent["actor"] = SENDER) =>
        append("handoff.state", actor, { from, id, state }, `handoff.state:${id}:${state}`);
      if (proof === "cancel") {
        stage("preparing", "cancelled");
        return;
      }
      append(
        "handoff.ready",
        RECIPIENT,
        { hold: `handoff-${id}-sample-app-tech`, id, role: RECIPIENT.role },
        `handoff.ready:${id}:${RECIPIENT.role}`,
      );
      stage("preparing", "prepared");
      stage("prepared", "sent");
      if (proof === "open") {
        return;
      }
      if (proof !== "missing-activation") {
        append(
          "handoff.active",
          RECIPIENT,
          { id, role: RECIPIENT.role },
          `handoff.active:${id}:${RECIPIENT.role}`,
        );
      }
      stage("sent", "completed", proof === "wrong-operator" ? RECIPIENT : SENDER);
    };
    addHandoff("complete", "complete");
    addHandoff("cancel", "cancel");
    addHandoff("open", "open");
    addHandoff("missing", "missing-activation");
    addHandoff("wrong", "wrong-operator");
    addHandoff("canonical", "complete");
    append("work.evidence", SENDER, { ref: "message:note-canonical" });
    const result = qualifyClosedHistory(source(), scope, anchor);
    expect(result.selected).toEqual(["note-complete", "note-cancel"]);
    expect(result.excluded.map(({ id, reason }) => [id, reason])).toEqual([
      ["note-open", "unknown-operational-reference"],
      ["note-missing", "unknown-operational-reference"],
      ["note-wrong", "unknown-operational-reference"],
      ["note-canonical", "canonical-message-reference"],
    ]);
    expect(qualifyClosedHistory(source(), SCOPE, anchor).selected).toEqual([]);
  });
});

describe("one-time closed message history", () => {
  it("waives only individual replacement and produces a matching checkpoint selection", () => {
    const { append, closed, events, head, send, source, window } = fixture();
    const anchor = closed("cutover-anchor");
    const selected = closed("old-selected");
    const bad = closed("bad-reducer", [], { bodySha256: "invalid" });
    const review = closed("owned-by-review");
    append("review.brief", RECIPIENT, { messageId: "owned-by-review" });
    const unresolved = closed("wake-pending");
    append("wake.claimed", RECIPIENT, {
      harness: "codex",
      messages: ["wake-pending"],
      role: RECIPIENT.role,
      wake: "wake-1",
    });
    window();
    const open = send("still-open");
    const result = qualifyClosedHistory(source(), SCOPE, anchor);
    expect(result.selected).toEqual(["old-selected"]);
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        { id: "cutover-anchor", reason: "checkpoint-anchor-protected", seq: anchor.seq },
        { id: "bad-reducer", reason: "checkpoint-payload-unqualified", seq: bad.seq },
        { id: "owned-by-review", reason: "operational-body-reference", seq: review.seq },
        { id: "wake-pending", reason: "delivery-unresolved", seq: unresolved.seq },
        { id: "still-open", reason: "open-message", seq: open.seq },
        expect.objectContaining({ id: "recent-0", reason: "within-window" }),
      ]),
    );
    expect(result.excluded.map(({ seq }) => seq)).toEqual(
      result.excluded.map(({ seq }) => seq).sort((a, b) => a - b),
    );
    expect(JSON.stringify(result)).not.toContain(BODY);
    expect(result.registryRevision).toBe(SCOPE.registryRevision);
    expect(result.window).toBe(100);
    expect(qualifyClosedHistory(source(), SCOPE, anchor)).toEqual(result);
    const { checkpoint } = prepareCompactionCheckpoint(
      events,
      {
        ...SCOPE,
        verifiedEvidence: {
          head: head(),
          messageIds: new Set(result.selected),
          registryRevision: SCOPE.registryRevision,
          routineEventSequences: new Set(),
        },
      },
      anchor,
    );
    expect(checkpoint.entries[selected.seq - 1]?.event.payload.body).toBeUndefined();
    expect(checkpoint.entries[anchor.seq - 1]?.event.payload.body).toBe(BODY);
  });

  it("keeps exact canonical references, transitive message links and open or uncertain scope", () => {
    const { append, closed, send, source, window } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const canonical = closed("canonical-notice", [{ kind: "message", ref: "child-notice" }]);
    const child = closed("child-notice", [{ kind: "message", ref: "leaf-notice" }]);
    const leaf = closed("leaf-notice");
    const held = closed("held-work", [{ kind: "work", ref: "sample-kit:sk-0001" }]);
    const answered = closed("known-closed", [
      { kind: "question", ref: "q-known" },
      { kind: "work", ref: "sample-kit:sk-0002" },
    ]);
    const unknown = closed("unknown-work", [{ kind: "work", ref: "sk-9999" }]);
    const pending = closed("pending-question", [{ kind: "question", ref: "q-pending" }]);
    const closeWork = send("close-work");
    const replacement = closed("close-replacement");
    append("msg.closed", RECIPIENT, {
      id: "close-work",
      state: "superseded",
      supersededBy: "close-replacement",
      work: "sample-kit:sk-0001",
    });
    append("work.started", SENDER, { id: "sk-0001", owner: SENDER.role, repository: "sample-kit" });
    append("work.finished", SENDER, {
      id: "sk-0002",
      owner: SENDER.role,
      repository: "sample-kit",
    });
    append(
      "question.opened",
      SENDER,
      { id: "q-known", role: SENDER.role },
      "question.opened:q-known",
    );
    append(
      "question.answered",
      SENDER,
      { id: "q-known", role: SENDER.role },
      "question.answered:q-known",
    );
    append(
      "question.opened",
      SENDER,
      { id: "q-pending", role: SENDER.role },
      "question.opened:q-pending",
    );
    append("recovery.reconciled", SENDER, {
      receipts: ["Reviewed (message:journal:canonical-notice)."],
    });
    window();
    const result = qualifyClosedHistory(source(), SCOPE, anchor);
    expect(result.selected).toEqual([String(answered.payload.id)]);
    expect(result.excluded.slice(0, 8)).toEqual([
      { id: "canonical-notice", reason: "canonical-message-reference", seq: canonical.seq },
      { id: "child-notice", reason: "protected-message-reference", seq: child.seq },
      { id: "leaf-notice", reason: "protected-message-reference", seq: leaf.seq },
      { id: "held-work", reason: "open-work-reference", seq: held.seq },
      { id: "unknown-work", reason: "unknown-operational-reference", seq: unknown.seq },
      { id: "pending-question", reason: "open-question-reference", seq: pending.seq },
      { id: "close-work", reason: "open-work-reference", seq: closeWork.seq },
      { id: "close-replacement", reason: "protected-message-reference", seq: replacement.seq },
    ]);
  });

  it("qualifies recorded answers independently of writeback and guards ambiguous question links", () => {
    const { append, closed, source, window } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const owner = SENDER.role;
    const replacementBinding = { ...SENDER, nativeId: RECIPIENT.nativeId };
    const answer = { by: "user", supersedes: null, text: "Use the verified result", work: null };
    const linked = { ...answer, work: "sk-0001" };
    for (const scenario of [
      "failed-writeback",
      "assigned-then-numbered",
      "numbered-directly",
      "backfilled",
      "projection-only",
      "wrong-owner",
      "wrong-binding",
      "worker-answer",
      "malformed-key",
      "duplicate",
      "crossed-work",
      "cancelled-after-answer",
      "numbering-conflict",
    ]) {
      const id = `q-${scenario}`;
      const question = (
        kind: string,
        fields: JsonObject,
        actor: StoredEvent["actor"] = SENDER,
        key = `question.${kind}:${id}`,
      ) => append(`question.${kind}`, actor, { id, ...fields }, key);
      question("opened", { role: owner, work: scenario === "crossed-work" ? "sk-0002" : null });
      closed(scenario, [{ kind: "question", ref: id }]);
      if (scenario === "backfilled") {
        question("answered", { ...linked, n: 1, role: owner });
      }
      if (scenario !== "projection-only") {
        const actor =
          scenario === "wrong-owner"
            ? RECIPIENT
            : scenario === "wrong-binding"
              ? { ...SENDER, nativeId: "unbound" }
              : scenario === "worker-answer"
                ? { ...SENDER, worker: "helper" }
                : replacementBinding;
        question(
          "answer-recorded",
          scenario === "backfilled" || scenario === "crossed-work" ? linked : answer,
          actor,
          scenario === "malformed-key" ? "unrelated-key" : undefined,
        );
      }
      if (scenario === "duplicate") {
        question("opened", { role: owner }, SENDER, "question.opened:duplicate-second");
      }
      if (scenario === "cancelled-after-answer") {
        question("cancelled", { reason: "Correction" });
      }
      if (scenario === "assigned-then-numbered") {
        question("answer-work", { work: linked.work });
      }
      if (
        ["assigned-then-numbered", "numbered-directly", "numbering-conflict"].includes(scenario)
      ) {
        question("answered", {
          ...linked,
          n: 1,
          role: owner,
          text: scenario === "numbering-conflict" ? "Conflicting answer" : linked.text,
        });
      }
      question("projection", { status: "failed" });
    }
    window();
    const result = qualifyClosedHistory(source(), SCOPE, anchor);
    expect(result.selected).toEqual([
      "failed-writeback",
      "assigned-then-numbered",
      "numbered-directly",
      "backfilled",
    ]);
    expect(result.excluded.slice(0, 9).map(({ id, reason }) => [id, reason])).toEqual([
      ["projection-only", "open-question-reference"],
      ...[
        "wrong-owner",
        "wrong-binding",
        "worker-answer",
        "malformed-key",
        "duplicate",
        "crossed-work",
        "cancelled-after-answer",
        "numbering-conflict",
      ].map((id) => [id, "unknown-operational-reference"]),
    ]);
  });

  it("classifies every link kind and propagates protection along message edges", () => {
    const { append, closed, source, window } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const inert = [
      "artifact",
      "commit",
      "event",
      "event-kind",
      "evidence",
      "policy",
      "release",
      "review",
      "unblock-recipient",
    ].map((kind) => closed(`inert-${kind}`, [{ kind, ref: "sample-ref" }]));
    closed("reply-target");
    closed("msg-target");
    closed("message-edges", [
      { kind: "msg", ref: "msg-target" },
      { kind: "reply", ref: "reply-target" },
    ]);
    closed("closed-work", [
      { kind: "evidence", ref: "sample-ref" },
      { kind: "work", ref: "sample-kit:sk-0002" },
    ]);
    const refused = {
      "dangling-reply": [{ kind: "reply", ref: "missing-original" }],
      "inert-then-handoff": [
        { kind: "commit", ref: "sample-ref" },
        { kind: "handoff", ref: "sample-handoff" },
      ],
      "inert-then-question": [
        { kind: "artifact", ref: "sample-ref" },
        { kind: "question", ref: "q-pending" },
      ],
      "inert-then-work": [
        { kind: "commit", ref: "sample-ref" },
        { kind: "work", ref: "sample-kit:sk-0001" },
      ],
      "unknown-kind": [{ kind: "sample-kind", ref: "sample-ref" }],
      "unknown-then-work": [
        { kind: "sample-kind", ref: "sample-ref" },
        { kind: "work", ref: "sample-kit:sk-0001" },
      ],
    };
    for (const [id, links] of Object.entries(refused)) {
      closed(id, links);
    }
    closed("leaf-msg");
    closed("leaf-reply");
    closed("protected-root", [
      { kind: "msg", ref: "leaf-msg" },
      { kind: "reply", ref: "leaf-reply" },
    ]);
    append("work.started", SENDER, { id: "sk-0001", owner: SENDER.role, repository: "sample-kit" });
    append("work.finished", SENDER, {
      id: "sk-0002",
      owner: SENDER.role,
      repository: "sample-kit",
    });
    append(
      "question.opened",
      SENDER,
      { id: "q-pending", role: SENDER.role },
      "question.opened:q-pending",
    );
    append("recovery.reconciled", SENDER, { receipts: ["protected-root"] });
    window();
    const result = qualifyClosedHistory(source(), SCOPE, anchor);
    expect(result.selected).toEqual([
      ...inert.map(({ payload }) => String(payload.id)),
      "reply-target",
      "msg-target",
      "message-edges",
      "closed-work",
    ]);
    const reasons = Object.fromEntries(
      result.excluded
        .filter(({ reason }) => reason !== "within-window")
        .map(({ id, reason }) => [id, reason]),
    );
    expect(reasons).toEqual({
      "dangling-reply": "unknown-operational-reference",
      "inert-then-handoff": "unknown-operational-reference",
      "inert-then-question": "open-question-reference",
      "inert-then-work": "open-work-reference",
      "leaf-msg": "protected-message-reference",
      "leaf-reply": "protected-message-reference",
      "protected-root": "canonical-message-reference",
      "unknown-kind": "unknown-operational-reference",
      "unknown-then-work": "open-work-reference",
    });
  });

  it("selects closed legacy imports and closes after their delivery attempts", () => {
    const { append, close, closed, send, source, window } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    append("msg.imported", IMPORTER, {
      body: BODY,
      bodySha256: sha256(BODY),
      createdAt: AT,
      from: SENDER.role,
      id: "legacy-handled",
      intent: "queue",
      legacy: { source: "sample" },
      links: [],
      state: "handled",
      to: RECIPIENT.role,
    });
    send("unconsumed-wake");
    append("wake.claimed", RECIPIENT, {
      conversation: "00000000-0000-4000-8000-000000000003",
      harness: "codex",
      messages: ["unconsumed-wake"],
      role: RECIPIENT.role,
      wake: "wake-accepted",
    });
    send("coalesced-wake");
    append("wake.coalesced", RECIPIENT, { messages: ["coalesced-wake"], wake: "wake-accepted" });
    append("wake.completed", RECIPIENT, {
      outcome: "accepted",
      role: RECIPIENT.role,
      wake: "wake-accepted",
    });
    close("unconsumed-wake");
    close("coalesced-wake");
    const late = closed("woken-after-close");
    append("wake.coalesced", RECIPIENT, { messages: ["woken-after-close"], wake: "wake-accepted" });
    window();
    const result = qualifyClosedHistory(source(), SCOPE, anchor);
    expect(result.selected).toEqual(["legacy-handled", "unconsumed-wake", "coalesced-wake"]);
    expect(result.excluded).toContainEqual({
      id: "woken-after-close",
      reason: "delivery-unresolved",
      seq: late.seq,
    });
  });

  it("preserves canonical delivery, work, handoff and message references in a COMPLETE-token cohort", () => {
    const { append, send, source, window } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const ids = ["eligible", "review", "bus", "work", "handoff", "linked", "unknown-link"];
    for (const id of ids) {
      const body = "Historical work was complete.";
      append("msg.imported", IMPORTER, {
        body,
        bodySha256: sha256(body),
        createdAt: AT,
        from: SENDER.role,
        id,
        intent: "queue",
        legacy: { source: "sample" },
        links: id === "unknown-link" ? [{ kind: "unknown", ref: "target" }] : [],
        state: "superseded",
        to: RECIPIENT.role,
      });
    }
    append("review.brief", RECIPIENT, { messageId: "review" });
    append("bus.complete", RECIPIENT, { messageId: "bus" });
    append("work.evidence", RECIPIENT, { ref: "message:work" });
    append("handoff.opened", RECIPIENT, { evidence: ["message:handoff"] });
    send("open-link", [{ kind: "message", ref: "linked" }]);
    window();
    const result = qualifyClosedHistory(
      source(),
      { ...SCOPE, legacyCompleteTokenMessageIds: new Set(ids) },
      anchor,
      new Map(ids.map((id) => [id, { legacyCompleteToken: true }])),
    );
    expect(result.selected).toEqual(["eligible"]);
    expect(result.excluded.map(({ id, reason }) => [id, reason])).toEqual([
      ["review", "operational-body-reference"],
      ["bus", "canonical-message-reference"],
      ["work", "canonical-message-reference"],
      ["handoff", "canonical-message-reference"],
      ["linked", "open-message-reference"],
      ["unknown-link", "unknown-operational-reference"],
    ]);
  });

  it("fails closed when the restored source or its anchor differs", () => {
    const { closed, events, source, window } = fixture();
    const anchor = closed("anchor");
    window();
    expect(() => qualifyClosedHistory(source(), SCOPE, { ...anchor, hash: GENESIS })).toThrow(
      "checkpoint-anchor-mismatch",
    );
    events[events.length - 1] = { ...events.at(-1)!, hash: GENESIS };
    expect(() => qualifyClosedHistory(source(), SCOPE, anchor)).toThrow("checkpoint-source-chain");
  });

  it("does not root archive-only cycles and preserves prior reduction evidence in replay", () => {
    const { append, closed, events, window } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const archiveOne = closed("archive-one", [{ kind: "message", ref: "archive-two" }]);
    const archiveTwo = closed("archive-two", [
      { kind: "message", ref: "archive-one" },
      { kind: "reply", ref: "newly-qualified" },
    ]);
    const newlyQualified = closed("newly-qualified");
    window();
    const readArchived = archive(events, anchor, ["archive-one", "archive-two"]);
    const later = append("registry.changed", RECIPIENT, {});
    const source = readArchived();
    const result = qualifyClosedHistory(source, SCOPE, anchor);
    expect(result.head).toEqual({ hash: later.hash, seq: later.seq });
    expect(result.selected).toEqual(["newly-qualified"]);
    expect(result.excluded.slice(0, 2)).toEqual([
      { id: "archive-one", reason: "already-compacted", seq: archiveOne.seq },
      { id: "archive-two", reason: "already-compacted", seq: archiveTwo.seq },
    ]);
    const exact = qualifyClosedHistory(source, SCOPE, anchor, new Map([["newly-qualified", {}]]));
    expect(exact.selected).toEqual(result.selected);
    expect(exact.excluded).toEqual([]);

    const { checkpoint, receipt } = prepareCompactionCheckpoint(
      source.tail.events,
      selectedScope(result.head, result.selected),
      anchor,
      source.previous,
    );
    for (const { seq } of [archiveOne, archiveTwo]) {
      expect(checkpoint.entries[seq - 1]).toEqual(source.previous.checkpoint.entries[seq - 1]);
    }
    expect(checkpoint.entries[newlyQualified.seq - 1]?.event.payload.body).toBeUndefined();
    expect(verifyClosedHistoryReplay(source, checkpoint, receipt, result.selected)).toMatchObject({
      head: result.head,
      removedBodies: 1,
      stateEquivalent: true,
    });
  });

  it.each(["active", "canonical", "bus", "unresolved", "review"] as const)(
    "propagates a late %s root through expired close evidence while leaving an archive-only peer eligible",
    (kind) => {
      const { append, closed, events, send, window } = fixture();
      const anchor = append("store.migrated", RECIPIENT, {});
      const expired = send("archived-bridge");
      // The graph must traverse the archived close evidence, not just the original's links.
      append("msg.closed", RECIPIENT, {
        evidence: ["message:linked-target"],
        id: "archived-bridge",
        state: "handled",
      });
      const target = closed("linked-target");
      closed("archive-peer", [{ kind: "message", ref: "archive-only-target" }]);
      closed("archive-only-target");
      window();
      const readArchived = archive(events, anchor, ["archived-bridge", "archive-peer"]);
      expect(qualifyClosedHistory(readArchived(), SCOPE, anchor).selected).toEqual([
        "linked-target",
        "archive-only-target",
      ]);

      if (kind === "active") {
        send("open-source", [{ kind: "message", ref: "archived-bridge" }]);
      } else if (kind === "canonical") {
        append("work.evidence", RECIPIENT, { ref: "message:archived-bridge" });
      } else if (kind === "bus") {
        append("bus.complete", RECIPIENT, { messageId: "archived-bridge" });
      } else if (kind === "review") {
        append("review.brief", RECIPIENT, { messageId: "archived-bridge" });
      } else {
        append("wake.claimed", RECIPIENT, {
          harness: "codex",
          messages: ["archived-bridge"],
          role: RECIPIENT.role,
          wake: "late-wake",
        });
      }
      const result = qualifyClosedHistory(readArchived(), SCOPE, anchor);
      expect(result.selected).toEqual(["archive-only-target"]);
      expect(result.excluded).toContainEqual({
        id: "archived-bridge",
        reason: "already-compacted",
        seq: expired.seq,
      });
      expect(result.excluded).toContainEqual({
        id: "linked-target",
        reason: "protected-message-reference",
        seq: target.seq,
      });
    },
  );

  it("retains descendants of an expired message still protected by the window or an unknown link", () => {
    const { append, closed, events, window } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    const windowTarget = closed("window-target");
    const unknownTarget = closed("unknown-target");
    closed("unknown-source", [
      { kind: "message", ref: "unknown-target" },
      { kind: "work", ref: "missing-work" },
    ]);
    closed("window-source", [{ kind: "message", ref: "window-target" }]);
    window();
    const readArchived = archive(events, anchor, ["unknown-source", "window-source"]);
    const baseline = qualifyClosedHistory(readArchived(), SCOPE, anchor);
    expect(baseline.selected).toEqual(["window-target"]);
    expect(baseline.excluded).toContainEqual({
      id: "unknown-target",
      reason: "protected-message-reference",
      seq: unknownTarget.seq,
    });
    const wider = qualifyClosedHistory(readArchived(), { ...SCOPE, messageWindow: 101 }, anchor);
    expect(wider.selected).toEqual([]);
    expect(wider.excluded).toContainEqual({
      id: "window-target",
      reason: "protected-message-reference",
      seq: windowTarget.seq,
    });
  });
});
