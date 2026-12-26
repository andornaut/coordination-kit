import { expect, it } from "vitest";

import { olderVersion } from "./version.ts";

it("orders releases by number and nothing else", () => {
  expect(olderVersion("9.10.0", "10.0.0")).toBe(true);
  expect(olderVersion("33.1.9", "33.2.0")).toBe(true);
  expect(olderVersion("34.0.0", "33.9.9")).toBe(false);
  expect(olderVersion("33.1.0", "33.1.0")).toBe(false);
  expect(olderVersion("33.1.0-rc.1", "34.0.0")).toBe(false);
  expect(olderVersion("33.1.0", "0.0.0-source")).toBe(false);
});
