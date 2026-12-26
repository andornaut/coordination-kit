import { describe, expect, it } from "vitest";

import type { Layout } from "../../core/configuration/layout.ts";
import { keyedMessageId } from "../../core/ids.ts";
import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { cancelQuestion, openQuestion } from "../decisions/questions.ts";
import { safeWakeBlocker } from "../projections/messageWake.ts";
import { ART, COORDINATOR, fakeCodex, storeFixture, withStore } from "../testStore.ts";
import { storeClose, storeInbox, storePeekMessage, storeSend } from "./service.ts";

const ART_ADDRESS = "archies-dog-walks/art";
const TECH_ADDRESS = "archies-dog-walks/tech";
const FIRST = keyedMessageId("game-coordinator", "first");
const SECOND = keyedMessageId("game-coordinator", "second");
const INDEPENDENT = keyedMessageId("game-coordinator", "independent");
const ART_ACTOR = { conversation: ART, address: ART_ADDRESS, session: "archie-art" };

/** Open the art session's question `id`, which withholds its wakes until `settle` cancels it. */
function ask(layout: Layout, id: string) {
  withStore(layout, (store) => openQuestion(store, ART_ACTOR, { id, title: "Proceed?" }));
  return () => withStore(layout, (store) => cancelQuestion(store, ART_ACTOR, id, "Settled"));
}

describe("per-message wake status", () => {
  it("binds a blocker to the recipient", () => {
    const question = { id: "q-art-17", kind: "question", owner: ART_ADDRESS };
    expect(safeWakeBlocker(question, ART_ADDRESS)).toEqual(question);
    expect(safeWakeBlocker(question, TECH_ADDRESS)).toBeNull();
    expect(safeWakeBlocker({ ...question, kind: "policy-hold" }, ART_ADDRESS)).toBeNull();
  });

  it("keeps a refused message visible to its recipient and never retries an identical send", async () => {
    const { layout } = storeFixture();
    const codex = fakeCodex(ART);
    const settle = ask(layout, "q-art-17");
    const sender = {
      clock: TEST_CLOCK,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      layout,
      ports: { connect: () => Promise.resolve(codex.client) },
    };
    const recipient = { clock: TEST_CLOCK, env: { CODEX_THREAD_ID: ART }, layout };
    const request = { body: "Hello, kept in the store.", key: "first", to: ART_ADDRESS };
    const result = await storeSend(sender, request);
    expect(result.wake).toMatchObject({
      evidence: {
        blocker: { id: "q-art-17", kind: "question", owner: ART_ADDRESS },
        nextAction: "take-at-safe-boundary",
        outcome: "refused",
        reason: "recipient-question-pending",
      },
      status: "refused",
    });

    settle();
    const repeated = await storeSend(sender, request);
    expect(repeated.duplicate).toBe(true);
    expect(repeated.wake).toEqual(result.wake);
    expect(codex.adds()).toHaveLength(0);

    await storeSend(sender, { body: "Unrelated recipient.", key: "independent", to: TECH_ADDRESS });
    const passive = await storeInbox(recipient, { peek: true });
    expect(passive).toMatchObject({
      count: 1,
      address: ART_ADDRESS,
      messages: [{ body: request.body, id: FIRST, state: "sent", to: ART_ADDRESS }],
    });
    expect((await storePeekMessage(sender, FIRST)).wake).toMatchObject(result.wake.evidence);
    expect((await storePeekMessage(sender, FIRST)).message).toMatchObject({
      state: "sent",
      takenAt: null,
    });
    expect(await storeInbox(recipient, { peek: true })).toEqual(passive);

    const taken = await storeInbox(recipient, {});
    expect(taken).toMatchObject({
      messages: [{ body: request.body, id: FIRST, state: "taken" }],
    });
    expect(await storeInbox(recipient, {})).toEqual(taken);
    expect(await storeInbox(recipient, { peek: true })).toEqual(taken);
    expect((await storePeekMessage(sender, FIRST)).wake).toMatchObject({
      nextAction: "reconcile-message",
      outcome: "refused",
      wake: result.wake.evidence.wake,
    });
    await storeClose(recipient, [FIRST]);
    expect(await storePeekMessage(sender, FIRST)).toMatchObject({
      message: { state: "closed" },
      wake: { nextAction: "none" },
    });
    expect((await storePeekMessage(sender, INDEPENDENT)).message.state).toBe("sent");
  });

  it("keeps an ambiguous attempt and separate coalesced message visible across projection replay", async () => {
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
    const request = { body: "Hello.", key: "first", to: ART_ADDRESS };
    const ambiguous = await storeSend(sender, request);
    const coalesced = await storeSend(sender, { ...request, key: "second" });
    expect(ambiguous.wake.evidence).toMatchObject({
      nextAction: "reconcile-without-resending",
      outcome: "ambiguous",
    });
    expect(coalesced.wake.evidence).toMatchObject({
      blocker: { id: ambiguous.wake.evidence.wake, kind: "wake", owner: ART_ADDRESS },
      nextAction: "reconcile-without-resending",
      outcome: "coalesced",
    });
    for (const key of ["first", "second"]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await storeSend(sender, { ...request, key })).duplicate).toBe(true);
    }
    expect(codex.adds()).toHaveLength(1);
    withStore(layout, (store) => {
      // An ambiguous wake never counts toward the failed-wake streak.
      expect(store.index.get("wake_failures", [ART_ADDRESS])).toBeUndefined();
    });
    expect((await storePeekMessage(sender, FIRST)).wake).toEqual(ambiguous.wake.evidence);
    expect((await storePeekMessage(sender, SECOND)).wake).toEqual(coalesced.wake.evidence);
  });

  it("keeps the first exact wake visible after a later successful attempt", async () => {
    const { layout } = storeFixture();
    const codex = fakeCodex(ART);
    const settle = ask(layout, "q-art-1");
    const sender = {
      clock: TEST_CLOCK,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      layout,
      ports: { connect: () => Promise.resolve(codex.client) },
    };
    const recipient = { clock: TEST_CLOCK, env: { CODEX_THREAD_ID: ART }, layout };
    const first = await storeSend(sender, { body: "Hello.", key: "first", to: ART_ADDRESS });
    settle();
    const later = await storeSend(sender, { body: "New arrival.", key: "second", to: ART_ADDRESS });
    await storeInbox(recipient, {});
    await storeClose(recipient, [FIRST]);

    const status = await storePeekMessage(sender, FIRST);
    expect(status.firstWake).toMatchObject({
      outcome: "refused",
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
