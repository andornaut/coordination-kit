import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadLayout } from "./layout.ts";
import { stateDirectory, StateRootError } from "./stateDirectory.ts";
import { makeWorkspaceFixture } from "./testWorkspace.ts";

describe("stateDirectory", () => {
  it("is the state directory without a pointer", () => {
    const layout = loadLayout(makeWorkspaceFixture().root);
    expect(stateDirectory(layout)).toBe(layout.varDir);
  });

  it("refuses a pre-20 pointer to an external state root, whatever it holds", () => {
    for (const content of [JSON.stringify({ schema: 2, stateRoot: "/abs" }), "{"]) {
      const layout = loadLayout(makeWorkspaceFixture().root);
      mkdirSync(layout.varDir, { recursive: true });
      writeFileSync(join(layout.varDir, "work-protocol.json"), content);
      expect(() => stateDirectory(layout)).toThrow(StateRootError);
    }
  });
});
