import { expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { MEMORY, Store } from "../db.ts";
import { proveCanonicalControlState } from "./canonicalReplayProof.ts";

function replay(role: string, scope: string, title: string) {
  const store = Store.open(TEST_CLOCK, MEMORY);
  const actor = { nativeId: null, role };
  store.transaction(() => {
    store.append({
      actor,
      key: "hold.set:h-1",
      kind: "hold.set",
      payload: { id: "h-1", reason: "Keep delivery parked", role, scope },
    });
    store.append({
      actor,
      key: "question.opened:q-1",
      kind: "question.opened",
      payload: { id: "q-1", role, title },
    });
  });
  return store;
}

it("matches exact hold and question records after the typed rename", () => {
  const old = replay("game-coordinator", "game:demo", "Verify the render");
  const current = replay("games-workspace", "app:demo", "Verify the render");
  const changed = replay("games-workspace", "app:demo", "A different question");
  try {
    expect(proveCanonicalControlState(old, current)).toMatchObject({
      holds: { records: 1 },
      questions: { records: 1 },
    });
    expect(() => proveCanonicalControlState(old, changed)).toThrow("conversion-control-mismatch");
  } finally {
    old.close();
    current.close();
    changed.close();
  }
});
