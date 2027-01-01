import { chmodSync, lstatSync, readFileSync } from "node:fs";

import { expect, it } from "vitest";

import { loadLayout } from "../core/configuration/layout.ts";
import { makeFixture } from "../core/testFixtures.ts";
import { configText, writeConfig } from "./configEdit.ts";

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

it("keeps the mode of the configuration that it rewrites", () => {
  const layout = loadLayout(makeFixture().root);
  chmodSync(layout.configFile, 0o664);
  writeConfig(layout, { schema: 4 });
  expect(JSON.parse(readFileSync(layout.configFile, "utf8"))).toEqual({ schema: 4 });
  expect(lstatSync(layout.configFile).mode & 0o777).toBe(0o664);
});
