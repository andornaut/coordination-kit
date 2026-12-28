import { expect, it } from "vitest";

import { logLines } from "./service.ts";

it("gives each line of the log its severity only in the journal", () => {
  expect(logLines(4, "run failed\nfor a reason\n", true)).toBe("<4>run failed\n<4>for a reason\n");
  expect(logLines(4, "run failed\n", false)).toBe("run failed\n");
});
