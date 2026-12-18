import { describe, expect, it } from "vitest";

import { parseDuration } from "./duration.ts";

describe("durations", () => {
  it("reads a whole number with a unit, or 0", () => {
    expect(parseDuration("0")).toBe(0);
    expect(parseDuration("50ms")).toBe(50);
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("15m")).toBe(900_000);
    expect(parseDuration("2h")).toBe(7_200_000);
  });

  it("refuses a bare number, a fraction, a sign, a leading zero or an unknown unit", () => {
    for (const text of ["30", "1.5s", "-1s", "+1s", "05s", "0s", "1d", "s", "", " 1s", "1 s"]) {
      expect(parseDuration(text), text).toBeNull();
    }
  });
});
