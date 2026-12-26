import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { TEST_CLOCK } from "../core/testFixtures.ts";
import { Store } from "./db.ts";

it("refuses an async transaction body on a journal and commits none of its events", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "store-transaction-")), "coordination");
  const store = Store.open(TEST_CLOCK, path);
  const actor = { conversation: null, address: "game-coordinator" };
  let pending: Promise<void> | undefined;
  try {
    expect(() =>
      store.transaction(() => {
        store.append({
          actor,
          key: "hold.set:a-1",
          kind: "hold.set",
          payload: {
            id: "a-1",
            reason: "Paused",
            address: actor.address,
            scope: "role:game-coordinator",
          },
        });
        pending = Promise.resolve();
        return pending;
      }),
    ).toThrow(expect.objectContaining({ code: "async-store-transaction" }));
    await pending;
    expect(store.head().seq).toBe(0);
  } finally {
    store.close();
  }
  const reopened = Store.open(TEST_CLOCK, path);
  try {
    expect(reopened.events()).toEqual([]);
  } finally {
    reopened.close();
  }
});
