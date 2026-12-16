import { describe, expect, it } from "vitest";

import { TEST_CLOCK, TEST_NOW } from "../core/testFixtures.ts";
import { MEMORY, Store } from "../store/db.ts";
import { convertCanonicalHistory } from "../store/maintenance/canonicalConversion.ts";
import { type PortablePair, provePortableConversion } from "./conversionProof.ts";
import { compact, type Entry, type Item, type Journal, localItems } from "./journal.ts";

const old = "game-coordinator";
const current = "games-workspace";
const at = TEST_NOW;
function item(repository: string, id: string, role: string, count = 5): Item {
  const entries: Entry[] = [
    { at, role, kind: "work.started", data: { owner: role } },
    { at, role, kind: "work.blocked", data: { blockOwner: role } },
    { at, role, kind: "work.unblocked", data: {} },
    { at, role, kind: "work.ready", data: {} },
    { at, role, kind: "work.finished", data: { owner: role, status: "done" } },
  ];
  return { repository, id, schema: 1, entries: entries.slice(0, count) };
}
function journal(...items: Item[]): Journal {
  return new Map(items.map((i) => [i.id, i]));
}
function pair(): PortablePair {
  const repository = "demo";
  return {
    repository,
    source: journal(item(repository, "ck-0001", old)),
    converted: journal(item(repository, "ck-0001", current)),
  };
}
describe("offline portable equivalence", () => {
  it("proves the entire sorted manifest and counts distinct changed entries independently", () => {
    const pairs = Array.from({ length: 8 }, (_, i) => {
      const repository = `repo-${String(i)}`;
      function items(role: string) {
        const unchanged = item(repository, "ck-0999", "demo/art");
        return journal(
          unchanged,
          ...Array.from({ length: 16 }, (_, j) =>
            item(repository, `ck-${String(1000 + j)}`, role, i * 16 + j < 23 ? 4 : 5),
          ),
        );
      }
      return { repository, source: items(old), converted: items(current) };
    });
    const required = { repositories: 8, items: 128, entries: 617 };
    const report = provePortableConversion(pairs, required);
    expect(report.actual).toBe(report.expected);
    expect(report.actual).not.toBe(report.source);
    expect(report.changed).toEqual(required);
    expect(provePortableConversion(pairs.reverse())).toEqual(report);
    expect(() => provePortableConversion(pairs.slice(1), required)).toThrow(
      "conversion-cohort-mismatch",
    );
  });
  it("compares normal projections across detached replay with the same ready revision", () => {
    const source = Store.open(TEST_CLOCK, MEMORY);
    const actor = { role: old, nativeId: null };
    const id = "demo";
    const owner = old;
    const candidate = {
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      policySha: "c".repeat(64),
      review: "off",
      branch: "demo",
      summary: "ready",
      evidence: "check",
    };
    for (const [kind, fields] of [
      ["project-task.proposed", { title: "Title", scope: "scope", dependsOn: [] }],
      ["project-task.approved", { approval: { kind: "user-decision", ref: "approval" } }],
      ["project-task.started", {}],
      ["project-task.ready", { candidate }],
    ] as const) {
      source.append({ actor, key: kind, kind, payload: { id, owner, ...fields } });
    }
    const result = convertCanonicalHistory({
      previous: undefined,
      tail: { events: source.events(), records: [] },
    });
    const target = Store.fromEvents(
      TEST_CLOCK,
      result.entries.map((e) => e.event),
    );
    try {
      const repository = "demo";
      const converted = localItems(target, repository, true);
      expect(converted.get(id)?.entries.at(-1)?.data.revision).toBe(source.head().hash);
      expect(target.head().hash).not.toBe(source.head().hash);
      const proof = provePortableConversion([
        { source: localItems(source, repository, true), converted, repository, roles: [old] },
      ]);
      expect(proof.changed.entries).toBe(4);
    } finally {
      source.close();
      target.close();
    }
  });
  it("requires the complete receipt preimage and independently recomputes the new receipt", () => {
    const { converted, repository, source } = pair();
    const original = compact(source.get("ck-0001")!);
    const next = compact(converted.get("ck-0001")!);
    const data = { source: journal(original), converted: journal(next), repository };
    expect(() => provePortableConversion([data])).toThrow("conversion-receipt-unverified");
    expect(provePortableConversion([{ ...data, histories: source }]).changed.items).toBe(1);
    data.converted = journal({ ...next, receipt: original.receipt! });
    expect(() => provePortableConversion([{ ...data, histories: source }])).toThrow(
      "conversion-portable-mismatch",
    );
  });
  it("refuses changed deployment proof, leaked legacy names and omitted items", () => {
    const p = pair();
    const evidence: Entry = {
      at,
      role: null,
      kind: "work.evidence",
      data: { stage: "deployed", sha: "a".repeat(40) },
    };
    const target = p.converted.get("ck-0001")!;
    p.source.get("ck-0001")!.entries.push(evidence);
    target.entries.push({ ...evidence, data: { ...evidence.data, sha: "b".repeat(40) } });
    expect(() => provePortableConversion([p])).toThrow("conversion-portable-mismatch");
    target.entries.pop();
    target.entries.push(evidence);
    for (const entries of [target.entries, p.source.get("ck-0001")!.entries]) {
      entries[1]!.data = { blockOwner: "game-coordinator-suffix" };
    }
    expect(() => provePortableConversion([p])).toThrow("conversion-portable-legacy");
    p.converted.clear();
    expect(() => provePortableConversion([p])).toThrow("conversion-item-count");
  });
});
