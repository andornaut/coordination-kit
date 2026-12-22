import { describe, expect, it } from "vitest";

import { TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { safeWakeBlocker } from "../projections/messageWake.ts";
import { ART, COORDINATOR, fakeCodex, storeFixture } from "../testStore.ts";
import { keyedMessageId, storeClose, storeInbox, storePeekMessage, storeSend } from "./service.ts";

const ART_ROLE = "archies-dog-walks/art";
const TECH_ROLE = "archies-dog-walks/tech";
const FIRST = keyedMessageId("game-coordinator", "first");
const SECOND = keyedMessageId("game-coordinator", "second");
const INDEPENDENT = keyedMessageId("game-coordinator", "independent");

describe("per-original wake status", () => {
  it("binds a blocker to the recipient", () => {
    const question = { id: "q-art-17", kind: "question", owner: ART_ROLE };
    expect(safeWakeBlocker(question, ART_ROLE)).toEqual(question);
    expect(safeWakeBlocker(question, TECH_ROLE)).toBeNull();
    expect(safeWakeBlocker({ ...question, kind: "policy-hold" }, ART_ROLE)).toBeNull();
  });

  it("keeps a guarded original visible to its recipient and never retries an identical send", async () => {
    const { layout } = storeFixture();
    const codex = fakeCodex(ART);
    let pending = true;
    const sender = {
      clock: TEST_CLOCK,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      layout,
      ports: {
        connect: () => Promise.resolve(codex.client),
        storeGuard: () =>
          pending
            ? {
                blocker: { id: "q-art-17", kind: "question" as const, owner: ART_ROLE },
                reason: "recipient-question-pending",
                status: "blocked" as const,
              }
            : { status: "clear" as const },
      },
    };
    const recipient = { clock: TEST_CLOCK, env: { CODEX_THREAD_ID: ART }, layout };
    const request = { body: "Original remains in the store.", key: "first", to: ART_ROLE };
    const result = await storeSend(sender, request);
    expect(result.wake).toMatchObject({
      evidence: {
        blocker: { id: "q-art-17", kind: "question", owner: ART_ROLE },
        nextAction: "collect-at-safe-boundary",
        outcome: "guarded",
        reason: "recipient-question-pending",
      },
      status: "guarded",
    });

    pending = false;
    const repeated = await storeSend(sender, request);
    expect(repeated.duplicate).toBe(true);
    expect(repeated.wake).toEqual(result.wake);
    expect(codex.adds()).toHaveLength(0);

    await storeSend(sender, { body: "Unrelated recipient.", key: "independent", to: TECH_ROLE });
    const passive = await storeInbox(recipient, { peek: true });
    expect(passive).toMatchObject({
      count: 1,
      crew: ART_ROLE,
      messages: [{ body: request.body, id: FIRST, state: "sent", to: ART_ROLE }],
    });
    expect((await storePeekMessage(sender, FIRST)).wake).toMatchObject(result.wake.evidence);
    expect((await storePeekMessage(sender, FIRST)).message).toMatchObject({
      state: "sent",
      takenAt: null,
    });
    expect(await storeInbox(recipient, { peek: true })).toEqual(passive);

    const collected = await storeInbox(recipient, {});
    expect(collected).toMatchObject({
      messages: [{ body: request.body, id: FIRST, state: "taken" }],
    });
    expect(await storeInbox(recipient, {})).toEqual(collected);
    expect(await storeInbox(recipient, { peek: true })).toEqual(collected);
    expect((await storePeekMessage(sender, FIRST)).wake).toMatchObject({
      nextAction: "reconcile-original",
      outcome: "guarded",
      wake: result.wake.evidence.wake,
    });
    await storeClose(recipient, FIRST, {});
    expect(await storePeekMessage(sender, FIRST)).toMatchObject({
      message: { state: "closed" },
      wake: { nextAction: "none" },
    });
    expect((await storePeekMessage(sender, INDEPENDENT)).message.state).toBe("sent");
  });

  it("keeps an ambiguous attempt and separate coalesced original visible across projection replay", async () => {
    const { layout } = storeFixture();
    const codex = fakeCodex(ART, () => {
      throw new Error("Connection dropped.");
    });
    const sender = {
      clock: TEST_CLOCK,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      layout,
      ports: { connect: () => Promise.resolve(codex.client) },
    };
    const request = { body: "Original.", key: "first", to: ART_ROLE };
    const ambiguous = await storeSend(sender, request);
    const coalesced = await storeSend(sender, { ...request, key: "second" });
    expect(ambiguous.wake.evidence).toMatchObject({
      nextAction: "reconcile-without-resending",
      outcome: "ambiguous",
    });
    expect(coalesced.wake.evidence).toMatchObject({
      blocker: { id: ambiguous.wake.evidence.wake, kind: "wake", owner: ART_ROLE },
      nextAction: "reconcile-without-resending",
      outcome: "coalesced",
    });
    for (const key of ["first", "second"]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await storeSend(sender, { ...request, key })).duplicate).toBe(true);
    }
    expect(codex.adds()).toHaveLength(1);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      // An ambiguous wake never counts toward the failed-wake streak.
      expect(store.index.get("wake_failures", [ART_ROLE])).toBeUndefined();
      store.rebuild();
    } finally {
      store.close();
    }
    expect((await storePeekMessage(sender, FIRST)).wake).toEqual(ambiguous.wake.evidence);
    expect((await storePeekMessage(sender, SECOND)).wake).toEqual(coalesced.wake.evidence);
  });

  it("keeps the first exact wake visible after a later successful attempt", async () => {
    const { layout } = storeFixture();
    const codex = fakeCodex(ART);
    let blocked = true;
    const sender = {
      clock: TEST_CLOCK,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      layout,
      ports: {
        connect: () => Promise.resolve(codex.client),
        storeGuard: () =>
          blocked
            ? { reason: "recipient-question-pending", status: "blocked" as const }
            : { status: "clear" as const },
      },
    };
    const recipient = { clock: TEST_CLOCK, env: { CODEX_THREAD_ID: ART }, layout };
    const first = await storeSend(sender, { body: "Original.", key: "first", to: ART_ROLE });
    blocked = false;
    const later = await storeSend(sender, { body: "New arrival.", key: "second", to: ART_ROLE });
    await storeInbox(recipient, {});
    await storeClose(recipient, FIRST, {});

    const status = await storePeekMessage(sender, FIRST);
    expect(status.firstWake).toMatchObject({
      outcome: "guarded",
      reason: "recipient-question-pending",
      wake: first.wake.evidence.wake,
    });
    expect(status.wake).toMatchObject({
      nextAction: "none",
      outcome: "accepted",
      wake: later.wake.evidence.wake,
    });
    expect(status.firstWake?.wake).not.toBe(status.wake.wake);
  });
});
