import { expect, it } from "vitest";

import { TEST_CLOCK } from "../../../core/testFixtures.ts";
import { MEMORY, Store } from "../../db.ts";
import { derivedId } from "../../messages/notices.ts";
import type { Actor, JsonObject } from "../../types.ts";
import { generationResetScope } from "./generationResetScope.ts";

const COORDINATOR: Actor = {
  nativeId: "00000000-0000-4000-8000-000000000001",
  role: "coordinator",
};
const TECH: Actor = { nativeId: "00000000-0000-4000-8000-000000000002", role: "tech" };
const SYSTEM: Actor = { nativeId: null, role: null };
const DELIVERY: Actor = { nativeId: null, role: "delivery-kit" };

function append(store: Store, kind: string, key: string, payload: JsonObject, actor = TECH) {
  return store.append({ actor, key, kind, payload }).event.seq;
}

function original(store: Store, id: string, input: JsonObject = {}) {
  append(
    store,
    "msg.imported",
    `msg.imported:${id}`,
    { body: `Original ${id}.`, id, links: [], state: "handled", to: "tech", ...input },
    COORDINATOR,
  );
}

it("keeps direct and transitive live references without protecting terminal historical citations", () => {
  const store = Store.open(TEST_CLOCK, MEMORY);
  try {
    original(store, "unread", { state: "sent" });
    original(store, "uncertain", { unconfirmed: true });
    original(store, "work-source", { links: [{ kind: "message", ref: "transitive" }] });
    original(store, "transitive");
    original(store, "body-source");
    original(store, "body-reference", { body: "See message:body-source.", state: "delivered" });
    original(store, "question-source");
    original(store, "hold-source");
    original(store, "request-source");
    original(store, "terminal-source");
    original(store, "expired-live-source", { body: null, state: "retained" });
    append(store, "work.started", "work.started:project:active", {
      id: "active",
      owner: "tech",
      repository: "project",
    });
    append(store, "work.evidence", "evidence-live", {
      id: "active",
      ref: "artifact:message:work-source",
      repository: "project",
    });
    append(store, "work.evidence", "evidence-terminal", {
      id: "closed",
      ref: "message:terminal-source",
      repository: "project",
    });
    append(store, "work.finished", "work.finished:project:closed", {
      id: "closed",
      owner: "tech",
      repository: "project",
    });
    append(store, "question.opened", "question.opened:decision", {
      id: "decision",
      role: "tech",
      title: "What should we do about message:question-source?",
    });
    append(store, "hold.set", "hold.set:hold", {
      id: "hold",
      reason: "Wait for message:hold-source",
      role: "tech",
      scope: "role:tech",
    });
    append(store, "request.imported", "request.imported:request", {
      id: "request",
      owner: "tech",
      source: { reference: "message:request-source" },
    });
    const scope = generationResetScope(store);
    expect(scope.keepMessageIds).toEqual(
      new Set([
        "body-reference",
        "body-source",
        "expired-live-source",
        "hold-source",
        "question-source",
        "request-source",
        "transitive",
        "uncertain",
        "unread",
        "work-source",
      ]),
    );
    expect(scope.retireMessageIds).toEqual(new Set(["terminal-source"]));
    expect(scope.inventory.messages.protectedWithoutBody).toEqual(["expired-live-source"]);
    expect(scope.inventory.active.ledger.questions?.count).toBe(1);
  } finally {
    store.close();
  }
});

it("retires obsolete transport without losing the active coalesced wake and overdue route keys", () => {
  const store = Store.open(TEST_CLOCK, MEMORY);
  try {
    original(store, "retained", { state: "retained" });
    original(store, "historical", { state: "sent", to: "coordinator" });
    const obsolete = append(
      store,
      "wake.claimed",
      "wake.claimed:obsolete",
      { count: 1, messages: ["historical"], role: "coordinator", wake: "obsolete" },
      SYSTEM,
    );
    append(
      store,
      "inbox.read",
      "inbox.read:coordinator",
      {
        delivered: ["historical"],
        role: "coordinator",
      },
      COORDINATOR,
    );
    append(
      store,
      "msg.closed",
      "msg.closed:historical",
      {
        id: "historical",
        state: "handled",
      },
      COORDINATOR,
    );
    original(store, "older-live", { state: "sent" });
    const claim = append(
      store,
      "wake.claimed",
      "wake.claimed:current",
      { count: 1, messages: ["older-live"], role: "tech", wake: "current" },
      SYSTEM,
    );
    original(store, "coalesced", { state: "sent" });
    const coalesced = append(
      store,
      "wake.coalesced",
      "wake.coalesced:current",
      { messages: ["coalesced"], role: "tech", wake: "current" },
      SYSTEM,
    );
    const messageId = derivedId("review-brief", "test", 1);
    append(
      store,
      "review.brief",
      "review.brief:test:1",
      {
        appId: "test",
        messageId,
        recipient: "coordinator",
        retentionRoutes: [{ episode: "ab".repeat(32), id: "retained", owner: "tech" }],
        slot: 1,
      },
      DELIVERY,
    );
    append(
      store,
      "bus.complete",
      "bus.complete:test:example",
      {
        appId: "test",
        sha: "example",
        source: "derived",
      },
      DELIVERY,
    );
    const scope = generationResetScope(store);
    expect(scope.keepMessageIds).toEqual(new Set(["retained", "older-live", "coalesced"]));
    expect(scope.retireMessageIds).toEqual(new Set(["historical"]));
    expect(scope.keepWakeIds).toEqual(new Set(["current"]));
    expect(scope.retireWakeSequences).toEqual(new Set([obsolete]));
    expect(scope.retireWakeSequences.has(claim)).toBe(false);
    expect(scope.retireWakeSequences.has(coalesced)).toBe(false);
    expect(scope.inventory.active.activeRetentionRoutes.count).toBe(1);
    expect(scope.inventory.active.delivery.bus_completes?.count).toBe(1);
    expect(scope.inventory.active.delivery.review_briefs?.count).toBe(1);
    expect(scope.inventory.active.messageWakes.count).toBe(2);
  } finally {
    store.close();
  }
});
