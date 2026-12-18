import { describe, expect, it } from "vitest";

import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { storeFixture } from "../testStore.ts";
import { keyedMessageId, storeClose } from "./service.ts";

describe("keyedMessageId", () => {
  it("derives one ID per sender and key", () => {
    const id = keyedMessageId("delivery-kit", "run-1");
    expect(keyedMessageId("delivery-kit", "run-1")).toBe(id);
    expect(keyedMessageId("game-coordinator", "run-1")).not.toBe(id);
    expect(keyedMessageId("delivery-kit", "a".repeat(256))).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each(["", "has space", "slash/key", "a".repeat(257)])(
    "refuses the key %j with invalid-key",
    (key) => {
      expect(() => keyedMessageId("delivery-kit", key)).toThrow(
        expect.objectContaining({ code: "invalid-key" }),
      );
    },
  );
});

describe("storeClose", () => {
  const FIRST = keyedMessageId("game-coordinator", "first");
  const SECOND = keyedMessageId("game-coordinator", "second");

  it.each([
    ["without a successor", {}, [SECOND]],
    ["that repeats an original", { supersededBy: SECOND }, [FIRST]],
  ])("refuses a batch %s with invalid-supersession-batch", async (_name, input, additional) => {
    const { layout } = storeFixture();
    const context = { ...TEST_CONTEXT, layout };
    const head = () => {
      const store = Store.forLayout(TEST_CONTEXT, layout);
      try {
        return store.head().seq;
      } finally {
        store.close();
      }
    };
    const before = head();
    await expect(storeClose(context, FIRST, input, additional)).rejects.toMatchObject({
      code: "invalid-supersession-batch",
    });
    expect(head()).toBe(before);
  });
});
