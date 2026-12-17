import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { codexSessionsDir, MAX_SPAWN_DEPTH, spawnAncestor, spawnParent } from "./codexLineage.ts";

// UUIDv7 IDs created 2024-06-10T02:35:18Z.
const CHILD = "01900000-0000-7000-8000-0000000000a1";
const PARENT = "00000000-0000-4000-8000-0000000000a2";
const ROOT = "00000000-0000-4000-8000-0000000000a3";

function meta(id: string, parent: unknown, extra: Record<string, unknown> = {}) {
  return {
    payload: {
      id,
      source: { subagent: { thread_spawn: { depth: 1, parent_thread_id: parent } } },
      ...extra,
    },
    type: "session_meta",
  };
}

/** A sessions directory holding each `[day, thread, first line]` rollout. */
function sessions(...rollouts: readonly (readonly [string, string, unknown])[]): string {
  const dir = mkdtempSync(join(tmpdir(), "ck-codex-lineage-"));
  for (const [day, thread, first] of rollouts) {
    mkdirSync(join(dir, day), { recursive: true });
    const line = typeof first === "string" ? first : JSON.stringify(first);
    writeFileSync(join(dir, day, `rollout-2024-06-09T22-35-18-${thread}.jsonl`), `${line}\n{}\n`);
  }
  return dir;
}

describe("spawnParent", () => {
  it.each<[string, readonly (readonly [string, string, unknown])[], string | null]>([
    ["a child on the local day before UTC", [["2024/06/09", CHILD, meta(CHILD, PARENT)]], PARENT],
    ["a child on the UTC day", [["2024/06/10", CHILD, meta(CHILD, PARENT)]], PARENT],
    [
      "a matching top-level parent",
      [["2024/06/10", CHILD, meta(CHILD, PARENT, { parent_thread_id: PARENT })]],
      PARENT,
    ],
    [
      "a root thread",
      [["2024/06/10", CHILD, { payload: { id: CHILD, source: "cli" }, type: "session_meta" }]],
      null,
    ],
    ["a day too far", [["2024/06/12", CHILD, meta(CHILD, PARENT)]], null],
    [
      "a different top-level parent",
      [["2024/06/10", CHILD, meta(CHILD, PARENT, { parent_thread_id: ROOT })]],
      null,
    ],
    ["another thread's record", [["2024/06/10", CHILD, meta(ROOT, PARENT)]], null],
    ["an invalid parent", [["2024/06/10", CHILD, meta(CHILD, "not-a-uuid")]], null],
    ["itself as parent", [["2024/06/10", CHILD, meta(CHILD, CHILD)]], null],
    [
      "another record type",
      [["2024/06/10", CHILD, { ...meta(CHILD, PARENT), type: "turn" }]],
      null,
    ],
    ["an unparsable first line", [["2024/06/10", CHILD, "{not json"]], null],
    [
      "two rollouts for the ID",
      [
        ["2024/06/09", CHILD, meta(CHILD, PARENT)],
        ["2024/06/10", CHILD, meta(CHILD, PARENT)],
      ],
      null,
    ],
  ])("reads %s", (_name, rollouts, expected) => {
    expect(spawnParent(sessions(...rollouts), CHILD)).toBe(expected);
  });

  it("needs a UUIDv7 thread ID to find its rollout", () => {
    expect(spawnParent(sessions(["2024/06/10", PARENT, meta(PARENT, ROOT)]), PARENT)).toBeNull();
  });
});

describe("spawnAncestor", () => {
  /** A chain of `length` UUIDv7 threads, each spawned by the next, ending at ROOT. */
  function chain(length: number): { readonly dir: string; readonly leaf: string } {
    const ids = Array.from(
      { length },
      (_, n) => `01900000-0000-7000-8000-${String(n + 1).padStart(12, "0")}`,
    );
    const dir = sessions(
      ...ids.map((id, n) => ["2024/06/10", id, meta(id, ids[n + 1] ?? ROOT)] as const),
    );
    return { dir, leaf: ids[0]! };
  }

  it("walks to the nearest accepted ancestor within the depth limit", () => {
    const near = chain(MAX_SPAWN_DEPTH);
    expect(spawnAncestor(near.dir, near.leaf, (id) => id === ROOT)).toBe(ROOT);
    const far = chain(MAX_SPAWN_DEPTH + 1);
    expect(spawnAncestor(far.dir, far.leaf, (id) => id === ROOT)).toBeNull();
    expect(spawnAncestor(near.dir, near.leaf, () => false)).toBeNull();
  });
});

describe("codexSessionsDir", () => {
  it("prefers an absolute CODEX_HOME over HOME", () => {
    expect(codexSessionsDir({ CODEX_HOME: "/codex", HOME: "/home/a" })).toBe("/codex/sessions");
    expect(codexSessionsDir({ HOME: "/home/a" })).toBe("/home/a/.codex/sessions");
    expect(codexSessionsDir({ CODEX_HOME: "relative", HOME: "/home/a" })).toBeNull();
    expect(codexSessionsDir({})).toBeNull();
  });
});
