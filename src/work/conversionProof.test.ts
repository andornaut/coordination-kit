import { describe, expect, it } from "vitest";

import { CLAUDE_COORDINATOR, TEST_CLOCK, TEST_NOW } from "../core/testFixtures.ts";
import { MEMORY, Store } from "../store/db.ts";
import { convertCanonicalHistory } from "../store/maintenance/canonicalConversion.ts";
import {
  finishRepositoryWork,
  readRepositoryWork,
  recordEvidence,
  startWork,
} from "../store/work-records/work.ts";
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
          ...Array.from({ length: 16 }, (_, j) => {
            const index = i * 16 + j;
            const work = item(repository, `ck-${String(1000 + j)}`, role, index < 23 ? 4 : 5);
            if (index < 83) {
              work.entries[0]!.data = {
                owner: role,
                parent: { repository: role, id: "root-0001" },
              };
            }
            return work;
          }),
        );
      }
      return { repository, source: items(old), converted: items(current) };
    });
    const required = { repositories: 8, items: 128, entries: 617 };
    const report = provePortableConversion(pairs, required);
    expect(report.actual).toBe(report.expected);
    expect(report.actual).not.toBe(report.source);
    expect(report.changed).toEqual(required);
    expect(report.parentReferences).toBe(83);
    expect(provePortableConversion(pairs.reverse())).toEqual(report);
    expect(() => provePortableConversion(pairs.slice(1), required)).toThrow(
      "conversion-cohort-mismatch",
    );
  });
  it("canonicalizes only parent links while preserving paired finishes and historical evidence", () => {
    const source = Store.open(TEST_CLOCK, MEMORY);
    const actor = { role: old, nativeId: CLAUDE_COORDINATOR };
    const prior = { repository: old, id: "ck-0001" };
    const root = { ...prior, repository: current };
    const second = { repository: old, id: "ck-0002" };
    for (const ref of [prior, root, second]) {
      startWork(source, actor, { ref, owner: old, parent: null });
    }
    finishRepositoryWork(source, actor, root, prior, old);
    for (const [index, ref] of [prior, root].entries()) {
      recordEvidence(source, actor, {
        ref,
        stage: "merged",
        sha: String(index + 1).repeat(40),
        evidenceRef: `historical:${old}`,
      });
    }
    const child = { role: "demo/art", nativeId: null };
    for (const [index, parent] of [prior, second, root].entries()) {
      startWork(source, child, {
        ref: { repository: "demo", id: `art-000${String(index + 1)}` },
        parent,
        owner: child.role,
        dispatch: old,
      });
    }
    const original = source.events();
    const { entries } = convertCanonicalHistory({
      previous: undefined,
      tail: { events: original, records: [] },
    });
    const target = Store.fromEvents(
      TEST_CLOCK,
      entries.map((entry) => entry.event),
    );
    try {
      for (const [index, { event }] of entries.entries()) {
        const input = original[index]!;
        expect(event.key).toBe(input.key);
        for (const field of ["repository", "pairedRepository", "ref", "dispatch", "sha", "id"]) {
          expect(event.payload[field]).toBe(input.payload[field]);
        }
      }
      const { children, record } = readRepositoryWork(target, root, prior);
      expect(record?.repositoryContinuity?.conflict).toBe(false);
      expect(record?.repositoryContinuity?.records.map((row) => row.repository)).toEqual([
        current,
        old,
      ]);
      expect(children.map((c) => c.id)).toEqual(["art-0001", "art-0003"]);
      const pairs = [current, "demo"].map((repository) => {
        const previous = repository === current ? old : undefined;
        return {
          repository,
          source: localItems(source, repository, false, previous),
          converted: localItems(target, repository, false, previous),
        };
      });
      const workspace = pairs[0]!.converted;
      expect([...workspace.keys()]).toEqual(["ck-0001", "ck-0002"]);
      expect(workspace.get(root.id)?.entries.map((e) => e.kind)).toEqual([
        "work.started",
        "work.finished",
        "work.evidence",
        "work.evidence",
      ]);
      const app = pairs[1]!.converted;
      expect([...app.values()].map((i) => i.entries[0]!.data.parent)).toEqual([
        root,
        { ...second, repository: current },
        root,
      ]);
      const proof = provePortableConversion(pairs);
      expect(proof.actual).toBe(proof.expected);
      expect(proof.parentReferences).toBe(2);
      app.get("art-0001")!.entries[0]!.data = {
        owner: child.role,
        parent: { ...second, repository: current },
      };
      expect(() => provePortableConversion(pairs)).toThrow("conversion-portable-mismatch");
    } finally {
      source.close();
      target.close();
    }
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
