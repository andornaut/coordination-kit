import { describe, expect, it } from "vitest";

import { eventHash, sha256 } from "../../eventCodec.ts";
import { GENESIS, type JsonObject, type StoredEvent } from "../../types.ts";
import { prepareCompactionCheckpoint } from "./checkpoint.ts";
import { qualifyClosedHistory } from "./closedHistory.ts";
import {
  activeClosedHistoryPolicy,
  boundClosedHistoryPolicy,
  closedHistoryPolicyBinding,
  closedHistoryPolicyCohort,
  POLICY_REVOKED,
  POLICY_SET,
} from "./closedHistoryPolicy.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-000000000001", role: "sample-kit" };
const RECIPIENT = { nativeId: "00000000-0000-4000-8000-000000000002", role: "sample-app/tech" };
const OTHER = { nativeId: "00000000-0000-4000-8000-000000000003", role: "sample-app/art" };
const MAINTAINER = { nativeId: "00000000-0000-4000-8000-000000000004", role: "coordinator" };
const SCOPE = {
  registeredGames: new Set(["sample-app"]),
  registeredRoles: new Set([SENDER.role, RECIPIENT.role, OTHER.role, MAINTAINER.role]),
  registryRevision: 3,
};
const BODY = "Synthetic message contents excluded from receipts.";
const OLD = "2026-01-01T00:00:00.000Z";
const NOW = "2026-03-01T00:00:00.000Z";
const TERMS = { approval: "user-decision-1", minAgeDays: 30, scope: "all", window: 100 };

function fixture() {
  const events: StoredEvent[] = [];
  let at = OLD;
  const append = (kind: string, actor: StoredEvent["actor"], payload: JsonObject) => {
    const previous = events.at(-1);
    const seq = events.length + 1;
    const draft = {
      actor,
      at,
      key: `${kind}:${seq}`,
      kind,
      payload,
      prevHash: previous?.hash ?? GENESIS,
      seq,
    };
    const event = { ...draft, hash: eventHash(draft) };
    events.push(event);
    return event;
  };
  const send = (id: string, to = RECIPIENT, extra: JsonObject = {}) =>
    append("msg.sent", SENDER, {
      body: BODY,
      bodySha256: sha256(BODY),
      createdAt: at,
      from: SENDER.role,
      id,
      intent: "queue",
      links: [],
      to: to.role,
      worker: null,
      ...extra,
    });
  const close = (id: string, actor = RECIPIENT) =>
    append("msg.closed", actor, { id, state: "handled" });
  const closed = (id: string, to = RECIPIENT, extra: JsonObject = {}) => {
    send(id, to, extra);
    close(id, to);
  };
  const setPolicy = (revision: number, terms: JsonObject = TERMS) =>
    append(POLICY_SET, MAINTAINER, {
      ...terms,
      id: "standing",
      issuer: MAINTAINER.role,
      revision,
    });
  const source = () => ({
    archives: [],
    events,
    previous: undefined,
    tail: { events, records: [] },
  });
  return {
    append,
    close,
    closed,
    events,
    send,
    setAt: (value: string) => (at = value),
    setPolicy,
    source,
  };
}

describe("standing closed-history policy", () => {
  it("binds the active revision and refuses a revoked or amended policy", () => {
    const { append, events, setPolicy } = fixture();
    expect(() => activeClosedHistoryPolicy(events, "standing")).toThrow(
      "compaction-policy-missing",
    );
    setPolicy(1);
    const first = activeClosedHistoryPolicy(events, "standing");
    expect(first).toMatchObject({ ...TERMS, issuer: MAINTAINER.role, revision: 1 });
    const binding = closedHistoryPolicyBinding(first);
    expect(boundClosedHistoryPolicy(events, binding)).toEqual(first);
    setPolicy(2, { ...TERMS, window: 150 });
    expect(() => boundClosedHistoryPolicy(events, binding)).toThrow("compaction-policy-changed");
    const amended = closedHistoryPolicyBinding(activeClosedHistoryPolicy(events, "standing"));
    expect(amended).toMatchObject({ revision: 2 });

    append(POLICY_REVOKED, MAINTAINER, {
      approval: "user-decision-2",
      id: "standing",
      issuer: MAINTAINER.role,
    });
    expect(() => boundClosedHistoryPolicy(events, amended)).toThrow("compaction-policy-revoked");
    setPolicy(3);
    expect(() => activeClosedHistoryPolicy(events, "standing")).toThrow(
      "compaction-policy-revoked",
    );
  });

  it("refuses an unverified issuer, a skipped revision and a window below the planner's", () => {
    const { append, events } = fixture();
    append(
      POLICY_SET,
      { nativeId: null, role: MAINTAINER.role },
      {
        ...TERMS,
        id: "standing",
        issuer: MAINTAINER.role,
        revision: 1,
      },
    );
    expect(() => activeClosedHistoryPolicy(events, "standing")).toThrow("policy-issuer-unverified");
    const skipped = fixture();
    skipped.setPolicy(2);
    expect(() => activeClosedHistoryPolicy(skipped.events, "standing")).toThrow(
      "compaction-policy-revision-invalid",
    );
    const narrow = fixture();
    narrow.setPolicy(1, { ...TERMS, window: 99 });
    expect(() => activeClosedHistoryPolicy(narrow.events, "standing")).toThrow(
      "compaction-policy-window-invalid",
    );
    const age = fixture();
    age.setPolicy(1, { ...TERMS, zeroFloor: true });
    expect(() => activeClosedHistoryPolicy(age.events, "standing")).toThrow(
      "compaction-policy-age-invalid",
    );
  });

  it.each([{ window: 0 }, { window: 100, zeroFloor: false }, { window: 101, zeroFloor: true }])(
    "rejects a zero-floor record without its exact replay fallback %j",
    (fields) => {
      const { events, setPolicy } = fixture();
      setPolicy(1, { ...TERMS, ...fields, minAgeDays: 0 });
      expect(() => activeClosedHistoryPolicy(events, "standing")).toThrow(
        "compaction-policy-window-invalid",
      );
    },
  );

  it("binds an explicit zero-floor revision without imposing a timestamp ordering floor", () => {
    const { close, events, send, setAt, setPolicy } = fixture();
    const original = send("collected");
    setAt(NOW);
    const handled = close("collected");
    setAt(OLD);
    const event = setPolicy(1, { ...TERMS, minAgeDays: 0, zeroFloor: true });
    const policy = activeClosedHistoryPolicy(events, "standing");
    const binding = { hash: event.hash, id: "standing", revision: 1, seq: event.seq };
    expect(closedHistoryPolicyBinding(policy)).toEqual(binding);
    expect(boundClosedHistoryPolicy(events, binding)).toMatchObject({
      approval: TERMS.approval,
      minAgeDays: 0,
      window: 0,
    });

    const zero = closedHistoryPolicyCohort(policy, null, event.at);
    const standard = closedHistoryPolicyCohort({ ...policy, window: 100 }, null, event.at);
    expect(typeof zero === "function" && zero(original, handled)).toEqual({
      member: true,
      withinAge: false,
    });
    expect(typeof standard === "function" && standard(original, handled)).toEqual({
      member: false,
      withinAge: true,
    });
  });

  it("derives the cohort from scope, age and window, with closed legacy imports", () => {
    const { append, close, closed, send, setAt, source } = fixture();
    const anchor = append("store.migrated", RECIPIENT, {});
    closed("old-selected");
    append(
      "msg.imported",
      { nativeId: null, role: null },
      {
        body: BODY,
        bodySha256: sha256(BODY),
        createdAt: OLD,
        from: SENDER.role,
        id: "legacy-handled",
        intent: "queue",
        legacy: { source: "sample" },
        links: [],
        state: "handled",
        to: RECIPIENT.role,
      },
    );
    closed("other-recipient", OTHER);
    send("still-open");
    send("retained");
    append("msg.retained", RECIPIENT, { id: "retained", reason: "kept" });
    closed("referenced");
    send("open-linker", RECIPIENT, { links: [{ kind: "message", ref: "referenced" }] });
    for (let index = 0; index < 120; index += 1) {
      closed(`window-${index}`);
    }
    send("closed-recently");
    setAt("2026-02-15T00:00:00.000Z");
    close("closed-recently");
    setAt(NOW);
    const head = append("session.started", RECIPIENT, { role: RECIPIENT.role });
    const roles = new Set([RECIPIENT.role]);
    const cohort = closedHistoryPolicyCohort(TERMS, roles, head.at);

    const result = qualifyClosedHistory(source(), SCOPE, anchor, cohort);
    expect(result.window).toBe(100);
    expect(result.selected).toEqual(
      expect.arrayContaining(["old-selected", "legacy-handled", "window-0", "window-20"]),
    );
    expect(result.selected).not.toContain("window-21");
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "still-open", reason: "open-message" }),
        expect.objectContaining({ id: "retained", reason: "retained-message" }),
        expect.objectContaining({ id: "referenced", reason: "open-message-reference" }),
        expect.objectContaining({ id: "open-linker", reason: "open-message" }),
        expect.objectContaining({ id: "window-119", reason: "within-window" }),
      ]),
    );
    const listed = [...result.selected, ...result.excluded.map(({ id }) => id)];
    expect(listed).not.toContain("other-recipient");
    expect(listed).not.toContain("closed-recently");
    for (const id of ["still-open", "retained", "referenced", "open-linker"]) {
      expect(result.selected).not.toContain(id);
    }

    // The most recent close and 120 window originals fill ranks 1 to 121.
    const wide = qualifyClosedHistory(source(), { ...SCOPE, messageWindow: 121 }, anchor, cohort);
    expect(wide.window).toBe(121);
    expect(wide.selected).toEqual(["old-selected", "legacy-handled"]);
    expect(wide.excluded).toContainEqual(
      expect.objectContaining({ id: "window-0", reason: "within-window" }),
    );
    const all = closedHistoryPolicyCohort(TERMS, null, head.at);
    expect(qualifyClosedHistory(source(), SCOPE, anchor, all).excluded).toContainEqual(
      expect.objectContaining({ id: "other-recipient", reason: "within-window" }),
    );
  });
  it("distinguishes minimum age from scope omission for expired roots", () => {
    const { append, closed, events, setAt } = fixture();
    const anchor = append("store.migrated", MAINTAINER, {});
    closed("scope-target");
    closed("age-target");
    closed("aged-other-root", OTHER, { links: [{ kind: "message", ref: "scope-target" }] });
    setAt("2026-02-25T00:00:00.000Z");
    closed("recent-other-root", OTHER, { links: [{ kind: "message", ref: "age-target" }] });
    setAt(NOW);
    for (let index = 0; index < 100; index += 1) {
      closed(`recent-main-${index}`);
      closed(`recent-other-${index}`, OTHER);
    }
    const terminal = events.at(-1)!;
    const head = { hash: terminal.hash, seq: terminal.seq };
    const { checkpoint, receipt } = prepareCompactionCheckpoint(
      events,
      {
        ...SCOPE,
        verifiedEvidence: {
          head,
          messageIds: new Set(["aged-other-root", "recent-other-root"]),
          registryRevision: SCOPE.registryRevision,
          routineEventSequences: new Set(),
        },
      },
      anchor,
    );
    const source = {
      archives: [],
      events: checkpoint.entries.map(({ event }) => event),
      previous: { checkpoint, selection: { ...receipt, id: "fixture-policy-previous" } },
      tail: { events: [], records: [] },
    };
    const policy = closedHistoryPolicyCohort(TERMS, new Set([RECIPIENT.role]), NOW);
    const result = qualifyClosedHistory(source, SCOPE, anchor, policy);
    expect(result.selected).toEqual(["scope-target"]);
    expect(result.excluded).toContainEqual(
      expect.objectContaining({ id: "age-target", reason: "protected-message-reference" }),
    );
    const exact = qualifyClosedHistory(
      source,
      SCOPE,
      anchor,
      new Map([
        ["scope-target", {}],
        ["age-target", {}],
      ]),
    );
    expect(exact.selected).toEqual(["scope-target", "age-target"]);
  });
});
