import { describe, expect, it } from "vitest";

import { eventHash, sha256 } from "../../eventCodec.ts";
import { busEventId, derivedId } from "../../messages/notices.ts";
import { DELIVERY_KIT_ACTOR, DELIVERY_KIT_ROLE } from "../../sessions/identity.ts";
import { GENESIS, type JsonObject, type StoredEvent } from "../../types.ts";
import { planFileCompaction } from "./plan.ts";
import { runnerNoticeVerifier } from "./runnerNotices.ts";

const GAME = "sample-game";
const SHA = "a".repeat(40);
const GAMES = new Set([GAME]);
const RECIPIENT = { nativeId: "00000000-0000-4000-8000-000000000001", role: "sample-game/tech" };

function sourceLinks(refs: readonly string[]) {
  return [{ kind: "commit", ref: SHA }, ...refs.map((ref) => ({ kind: "event", ref }))];
}

function journal() {
  const events: StoredEvent[] = [];

  function append(
    kind: string,
    key: string,
    payload: JsonObject,
    actor = DELIVERY_KIT_ACTOR,
  ): StoredEvent {
    const draft = {
      actor,
      at: "2026-11-20T00:00:00.000Z",
      key: `${kind}:${key}`,
      kind,
      payload,
      prevHash: events.at(-1)?.hash ?? GENESIS,
      seq: events.length + 1,
    };
    const event = { ...draft, hash: eventHash(draft) };
    events.push(event);
    return event;
  }

  function bus(kind: string, type: string, status: string, sha = SHA): string {
    const key = `runner-attempt:${type}`;
    const id = busEventId(GAME, type, key);
    // These are also the fields left by reduction. Notice proof does not require detail text.
    append("bus.event", id, { appId: GAME, id, key, kind, sha, status, type });
    return id;
  }

  function notice(id: string, refs: readonly string[]): StoredEvent {
    const body = "A synthetic delivery notice whose prose is irrelevant to identity.";
    return append("msg.sent", id, {
      body,
      bodySha256: sha256(body),
      from: DELIVERY_KIT_ACTOR.role,
      id,
      links: sourceLinks(refs),
      to: RECIPIENT.role,
    });
  }

  function complete(id: string, source: "derived" | "legacy-line"): StoredEvent {
    return append("bus.complete", `${GAME}:${SHA}`, {
      appId: GAME,
      messageId: id,
      sha: SHA,
      source,
    });
  }

  return { append, bus, complete, events, notice };
}

describe("runner notice compaction proof", () => {
  it("checks the exact runner identity, leaving foreign notices and legacy bodies unchanged", () => {
    const { bus, events, notice } = journal();
    const ref = bus("runner", "runner_failed", "failed");
    const id = derivedId("bus-event", ref);
    const original = notice(id, [ref]);
    const foreign = notice("a-foreign-notice", [ref]);
    const old = notice(derivedId("complete", GAME, SHA), []);
    const verify = runnerNoticeVerifier(events, GAMES);

    expect(verify(original)).toBe("verified");
    expect(runnerNoticeVerifier([], GAMES)(original)).toBe("unverified");
    expect(verify(foreign)).toBeUndefined();
    expect(verify(old)).toBeUndefined();
    expect(verify({ ...original, kind: "msg.imported" })).toBeUndefined();
  });

  it("requires a canonical completion and every distinct passing stage before the notice", () => {
    const { bus, complete, events, notice } = journal();
    const gate = bus("gate", "gate_skipped", "skipped");
    const push = bus("push", "push", "ok");
    const ci = bus("ci", "ci_success", "ok");
    const deploy = bus("deploy", "deploy_disabled", "skipped");
    const progress = bus("ci", "ci_pending", "ok");
    const foreign = bus("deploy", "deploy_success", "ok", "b".repeat(40));
    const id = derivedId("complete", GAME, SHA);
    const original = notice(id, [gate, push, ci, deploy]);
    const withSources = (refs: readonly string[]) => ({
      ...original,
      payload: { ...original.payload, links: sourceLinks(refs) },
    });
    const completeRecord = complete(id, "derived");
    const verify = runnerNoticeVerifier(events, GAMES);

    expect(verify(original)).toBe("verified");
    expect(verify(withSources([gate, push, progress, deploy]))).toBe("unverified");
    expect(verify(withSources([gate, push, ci, foreign]))).toBe("unverified");
    expect(verify(withSources([gate, push, ci]))).toBe("unverified");
    expect(runnerNoticeVerifier(events.slice(0, -1), GAMES)(original)).toBe("unverified");
    expect(runnerNoticeVerifier(events, GAMES)({ ...original, seq: completeRecord.seq })).toBe(
      "unverified",
    );
  });

  it("accepts the legacy runner line as the source of a structured new completion", () => {
    const { bus, complete, events, notice } = journal();
    const ref = bus("runner", "complete", "ok");
    const id = derivedId("complete", GAME, SHA);
    const original = notice(id, [ref]);
    complete(id, "legacy-line");
    expect(runnerNoticeVerifier(events, GAMES)(original)).toBe("verified");
  });

  it("protects an unverified synthetic notice without granting a verified notice other eligibility", () => {
    const { append, bus, events, notice } = journal();
    const ref = bus("runner", "runner_failed", "failed");
    const verified = derivedId("bus-event", ref);
    const absent = busEventId(GAME, "runner_failed", "absent-attempt");
    const unverified = derivedId("bus-event", absent);
    notice(verified, [ref]);
    notice(unverified, [absent]);
    append("msg.closed", verified, { id: verified, state: "handled" }, RECIPIENT);
    append("msg.closed", unverified, { id: unverified, state: "handled" }, RECIPIENT);

    const reasons = new Map<unknown, unknown>();
    planFileCompaction(
      events,
      {
        registeredGames: GAMES,
        registeredRoles: new Set([DELIVERY_KIT_ROLE, RECIPIENT.role]),
        registryRevision: 1,
      },
      new Set(),
      (event, reason) => reasons.set(event.payload.id, reason),
    );
    expect(reasons.get(verified)).toBe("within-window");
    expect(reasons.get(unverified)).toBe("operational-body-reference");
  });
});
