import { expect, it } from "vitest";

import { isLine } from "./limits.ts";

it("counts characters and not UTF-16 units, and takes one line without NUL", () => {
  expect(isLine("ab\u{1F600}", 3)).toBe(true);
  expect(isLine("abc\u{1F600}", 3)).toBe(false);
  for (const text of [" ", "a\nb", "a\r", "a\0"]) {
    expect(isLine(text, 9)).toBe(false);
  }
});
