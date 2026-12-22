import { describe, expect, it } from "vitest";

import { keyedMessageId } from "./service.ts";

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
