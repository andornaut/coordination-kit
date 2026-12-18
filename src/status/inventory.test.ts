import { describe, expect, it, vi } from "vitest";

import { systemGit } from "../core/git.ts";
import { workCommit, workStart } from "../work/live.ts";
import { commit, IDS, itemOf, KIT, live, liveFixture, workFile } from "../work/testLive.ts";
import { collectInventory } from "./collect.ts";

// The IDs of the items the shipment matcher derives from Git history.
const matched = vi.hoisted(() => [] as string[]);
vi.mock("./shipment.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shipment.ts")>();
  return {
    ...actual,
    createShipmentMatcher: (...args: Parameters<typeof actual.createShipmentMatcher>) => {
      const match = actual.createShipmentMatcher(...args);
      return (input: Parameters<typeof match>[0]) => {
        matched.push(input.work.id);
        return match(input);
      };
    },
  };
});

describe("work inventory", () => {
  it("reports a closed item's recorded evidence and derives only the rest from history", () => {
    const fixture = liveFixture({
      kit: {
        "sk-0001": workFile("sk-0001", "Open item", "approved"),
        "sk-0002": workFile("sk-0002", "Recorded closed item", "approved"),
        "sk-0003": workFile("sk-0003", "Unrecorded closed item", "done"),
      },
    });
    const kit = live(fixture, IDS.kit);
    const recorded = itemOf(kit, KIT, "sk-0002");
    workStart(kit, recorded);
    const landed = commit(fixture.kit, "Implement sk-0002", { "src/b.ts": "b\n" });
    workCommit(kit, recorded, { sha: landed, stage: "merged" });
    workCommit(kit, recorded, { sha: landed, stage: "deployed" });
    commit(fixture.kit, "Close sk-0002", {
      "docs/work/sk-0002.md": workFile("sk-0002", "Recorded closed item", "done"),
    });
    const cited = commit(fixture.kit, "Implement sk-0001", { "src/a.ts": "a\n" });

    matched.length = 0;
    const env = { PATH: process.env.PATH };
    const { items } = collectInventory({ git: systemGit(env), io: { env } }, fixture.root);
    const kitItems = items.filter(({ app }) => app === KIT);

    expect(matched.sort()).toEqual(["sk-0001", "sk-0003"]);
    expect(kitItems.find(({ id }) => id === "sk-0001")).toMatchObject({
      delivery: { landing: { rule: "id", sha: cited } },
      status: "approved",
    });
    expect(kitItems.find(({ id }) => id === "sk-0002")).toMatchObject({
      completedAt: expect.any(String),
      delivery: { landing: { rule: "recorded-merge", sha: landed } },
      deliveryEvidence: "deployed",
      deliverySource: { deployment: "store", landing: "store" },
      deliveryVerified: true,
      status: "done",
    });
    expect(kitItems.find(({ id }) => id === "sk-0003")).toMatchObject({ status: "done" });
  });
});
