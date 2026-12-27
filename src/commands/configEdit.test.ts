import { expect, it } from "vitest";

import { configText } from "./configEdit.ts";

it("writes an array of plain values on one line when it fits, and expands every other one", () => {
  const value = {
    empty: [],
    long: Array.from({ length: 12 }, (_, index) => `role-${index}`),
    mixed: [{ name: "a" }],
    projects: { sample: { roles: ["art", 'a "b", [c]\n\\'], limits: [1, true, null] } },
  };
  const text = configText(value);
  expect(JSON.parse(text)).toEqual(value);
  expect(text).toBe(`{
  "empty": [],
  "long": [
${value.long.map((name) => `    "${name}"`).join(",\n")}
  ],
  "mixed": [
    {
      "name": "a"
    }
  ],
  "projects": {
    "sample": {
      "roles": ["art", "a \\"b\\", [c]\\n\\\\"],
      "limits": [1, true, null]
    }
  }
}
`);
});
