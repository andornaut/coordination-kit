import { describe, expect, it } from "vitest";

import { ReasonedStoreError } from "../store/types.ts";
import { type Entry, type Item, type Journal, validate } from "./journal.ts";
import { advance, combine, reconcile } from "./sync.ts";

const APP = "sample-kit";
const OWNER = APP;

function entry(kind: string, data: Entry["data"] = {}, minute = 0): Entry {
  return { at: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString(), data, kind, role: OWNER };
}

const started = entry("work.started", { owner: OWNER });
const blocked = entry("work.blocked", {}, 1);
const unblocked = entry("work.unblocked", {}, 2);
const ready = entry("work.ready", {}, 3);
const finished = entry("work.finished", { owner: OWNER, sha: "a".repeat(40) }, 4);

function item(id: string, ...entries: Entry[]): Item {
  return { entries, id, repository: APP, schema: 1 };
}

function journal(...items: Item[]): Journal {
  return new Map(items.map((value) => [value.id, value]));
}

function reason(action: () => unknown): string | null {
  try {
    action();
    return null;
  } catch (error) {
    return error instanceof ReasonedStoreError ? `${error.code}: ${error.reason}` : String(error);
  }
}

describe("journal reconcile", () => {
  it("advances only by appending entries", () => {
    const base = item("sk-0001", started);
    expect(advance(base, item("sk-0001", started, ready))).toBe(true);
    expect(advance(base, base)).toBe(true);
    expect(advance(item("sk-0001", started, ready), base)).toBe(false);
    expect(advance(base, item("sk-0001", ready))).toBe(false);
  });

  it("combines two sides into the longer when one continues the other", () => {
    const short = item("sk-0001", started);
    const long = item("sk-0001", started, blocked, unblocked);
    expect(combine(undefined, short, long)).toBe(long);
    expect(combine(undefined, long, short)).toBe(long);
    expect(combine(short, long, short)).toBe(long);
    // Diverged entries after the shared start are a conflict.
    expect(combine(short, item("sk-0001", started, ready), long)).toBeUndefined();
    // The local side must continue the base, or be its start.
    expect(combine(long, item("sk-0001", ready), long)).toBeUndefined();
  });

  it("merges each side, imports what the local side lacks and keeps diverged items in remote form", () => {
    const base = journal(item("sk-0001", started));
    const local = journal(
      item("sk-0001", started),
      item("sk-0002", started, ready),
      item("sk-0004", started, blocked),
      item("sk-0005", {
        ...started,
        data: { owner: OWNER, parent: { id: "sk-0004", repository: APP } },
      }),
    );
    const remote = journal(
      item("sk-0001", started, ready),
      item("sk-0003", started),
      item("sk-0004", started, ready),
    );
    const { conflicts, diverged, incoming, merged } = reconcile(base, local, remote);
    expect(diverged).toEqual(["sk-0004"]);
    expect(conflicts).toEqual(["sk-0005"]);
    expect([...incoming]).toEqual([
      ["sk-0001", [ready]],
      ["sk-0003", [started]],
    ]);
    expect([...merged.keys()].sort()).toEqual(["sk-0001", "sk-0002", "sk-0003", "sk-0004"]);
    expect(merged.get("sk-0004")).toEqual(remote.get("sk-0004"));
    expect(merged.get("sk-0002")).toEqual(local.get("sk-0002"));
  });

  it("refuses a remote that lost history the clone saw, and an item `admit` refuses", () => {
    const base = journal(item("sk-0001", started, ready));
    expect(() => reconcile(base, base, journal(item("sk-0001", started)))).toThrow(
      "work-journal-history-lost",
    );
    const remote = journal(item("sk-0002", started));
    const { conflicts, merged } = reconcile(new Map(), new Map(), remote, () => false);
    expect(conflicts).toEqual(["sk-0002"]);
    expect(merged.get("sk-0002")).toEqual(remote.get("sk-0002"));
  });
});

describe("journal validation", () => {
  it("names the item and the rule it breaks", () => {
    const check = (...entries: Entry[]) =>
      reason(() => validate(journal(item("sk-0001", ...entries)), APP, [OWNER]));
    expect(check(started, ready, finished)).toBeNull();
    expect(check(started, unblocked)).toBe(
      "work-journal-invalid: sk-0001: work.unblocked: without a block",
    );
    expect(check(started, finished, ready)).toBe(
      "work-journal-invalid: sk-0001: work.ready: follows the close",
    );
    expect(check(started, { ...finished, data: { owner: OWNER, sha: "not-a-sha" } })).toBe(
      "work-journal-invalid: sk-0001: work.finished: sha is not the commit of a done finish",
    );
    expect(check(started, entry("work.evidence", { sha: "a".repeat(40), stage: "merged" }))).toBe(
      "work-journal-invalid: sk-0001: work.evidence: not a shared kind",
    );
    expect(check({ ...started, role: "other-role" })).toBe(
      "work-journal-invalid: sk-0001: work.started: not by its owner",
    );
  });
});
