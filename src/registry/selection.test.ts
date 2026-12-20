import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { loadLayout, roleKeys } from "../core/configuration/layout.ts";
import {
  coordinatorConfig,
  makeFixture,
  registryInput,
  TEST_CLOCK,
  writeFixtureJson,
} from "../core/testFixtures.ts";
import { resolveHarness } from "./resolve.ts";
import type { Registry, RegistryDraft } from "./schema.ts";
import { switchHarness } from "./selection.ts";
import { createRegistry, readRegistry, RevisionConflict, updateRegistry } from "./store.ts";

function setup() {
  const fixture = makeFixture();
  const original = loadLayout(fixture.root);
  const config = coordinatorConfig() as { apps: Record<string, unknown> };
  config.apps.ada = {
    defaultRole: "tech",
    name: "Ada the Navigator",
    path: "../ada",
    roles: ["art", "gameplay", "tech"],
  };
  writeFixtureJson(original.configFile, config);
  const layout = loadLayout(fixture.root);
  const roles = Object.fromEntries(
    roleKeys(layout.config).map((key, index) => [
      key,
      {
        activation: { marker: `role-${index}` },
        branch: "main",
        conversations: {
          claude: `00000000-0000-4000-8000-${String(index + 101).padStart(12, "0")}`,
          codex: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        },
        ownership: "active",
        phase: "source-held",
      },
    ]),
  );
  const input = { ...registryInput(), harness: "codex", roles } as unknown as Omit<
    Registry,
    "revision" | "updatedAt"
  >;
  createRegistry(TEST_CLOCK, layout, input);
  return layout;
}

const ARCHIE = "archies-dog-walks";

describe("switchHarness", () => {
  it("moves only the listed roles and keeps every other field", () => {
    const layout = setup();
    const before = readRegistry(layout);
    const next = switchHarness(
      TEST_CLOCK,
      layout,
      before,
      layout.config.apps[ARCHIE]!.roles,
      "claude",
    );
    const expected = structuredClone(before.roles) as RegistryDraft["roles"];
    for (const role of layout.config.apps[ARCHIE]!.roles) {
      expected[role]!.harness = "claude";
    }
    expect(next).toEqual({ ...before, revision: 2, updatedAt: next.updatedAt, roles: expected });
    expect(readRegistry(layout)).toEqual(next);
    expect(resolveHarness(next, "chibis-way-home/tech")).toBe("codex");
    expect(next.roles[`${ARCHIE}/tech`]!.phase).toBe("source-held");
  });

  it("clears the override when the target is the registry default and skips unchanged roles", () => {
    const layout = setup();
    const moved = switchHarness(
      TEST_CLOCK,
      layout,
      readRegistry(layout),
      [`${ARCHIE}/tech`],
      "claude",
    );
    const back = switchHarness(TEST_CLOCK, layout, moved, [`${ARCHIE}/tech`], "codex");
    expect(Object.hasOwn(back.roles[`${ARCHIE}/tech`]!, "harness")).toBe(false);
    expect(switchHarness(TEST_CLOCK, layout, back, [`${ARCHIE}/tech`, "absent"], "codex")).toBe(
      back,
    );
    expect(readRegistry(layout).revision).toBe(back.revision);
  });

  it("empties the /clear chain of a role whose effective harness changes", () => {
    const layout = setup();
    const chain = ["00000000-0000-4000-8000-000000000901"];
    const seeded = updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.roles[`${ARCHIE}/tech`]!.clearedFrom = chain;
      draft.roles["chibis-way-home/tech"]!.clearedFrom = chain;
    });
    const moved = switchHarness(
      TEST_CLOCK,
      layout,
      seeded,
      [`${ARCHIE}/tech`, "chibis-way-home/tech"],
      "codex",
    );
    expect(moved).toBe(seeded);
    const next = switchHarness(TEST_CLOCK, layout, seeded, [`${ARCHIE}/tech`], "claude");
    expect(Object.hasOwn(next.roles[`${ARCHIE}/tech`]!, "clearedFrom")).toBe(false);
    expect(next.roles["chibis-way-home/tech"]!.clearedFrom).toEqual(chain);
  });

  it("refuses a stale revision and leaves the file unchanged", () => {
    const layout = setup();
    const stale = readRegistry(layout);
    updateRegistry(TEST_CLOCK, layout, stale.revision, () => {});
    const before = readFileSync(layout.registryFile);
    expect(() => switchHarness(TEST_CLOCK, layout, stale, ["game-coordinator"], "claude")).toThrow(
      RevisionConflict,
    );
    expect(readFileSync(layout.registryFile)).toEqual(before);
  });
});
