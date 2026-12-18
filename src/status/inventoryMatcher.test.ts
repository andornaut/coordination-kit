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

describe("work inventory history reads", () => {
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

  it("reads a closed release and a closed source item from their recorded evidence", () => {
    const shipped = (id: string, title: string, status: string, shipment: string) =>
      workFile(id, title, status).replace(
        `status: ${status}`,
        `status: ${status}\nshipment: ${shipment}`,
      );
    const fixture = liveFixture({
      kit: {
        "sk-0001": shipped("sk-0001", "Released item", "approved", "release"),
        "sk-0002": shipped("sk-0002", "Source item", "approved", "source"),
        "sk-0003": shipped("sk-0003", "Unpublished release", "approved", "release"),
      },
    });
    const kit = live(fixture, IDS.kit);
    const landed = commit(fixture.kit, "Implement the items", { "src/a.ts": "a\n" });
    for (const id of ["sk-0001", "sk-0002", "sk-0003"]) {
      const ref = itemOf(kit, KIT, id);
      workStart(kit, ref);
      workCommit(kit, ref, { sha: landed, stage: "merged" });
    }
    workCommit(kit, itemOf(kit, KIT, "sk-0001"), {
      ref: "release:v1.0.0",
      sha: landed,
      stage: "published",
    });
    workCommit(kit, itemOf(kit, KIT, "sk-0002"), { sha: landed, stage: "verified" });
    commit(fixture.kit, "Close the items", {
      "docs/work/sk-0001.md": shipped("sk-0001", "Released item", "done", "release"),
      "docs/work/sk-0002.md": shipped("sk-0002", "Source item", "done", "source"),
      "docs/work/sk-0003.md": shipped("sk-0003", "Unpublished release", "done", "release"),
    });

    matched.length = 0;
    const env = { PATH: process.env.PATH };
    const { items } = collectInventory({ git: systemGit(env), io: { env } }, fixture.root);
    const byId = (id: string) => items.find((entry) => entry.app === KIT && entry.id === id);

    expect(matched).toEqual([]);
    expect(byId("sk-0001")).toMatchObject({
      deliveryEvidence: "deployed",
      deliverySource: { deployment: "store", landing: "store" },
      deliveryVerified: true,
      status: "done",
    });
    expect(byId("sk-0002")).toMatchObject({
      deliveryEvidence: "source",
      deliveryVerified: true,
      status: "done",
    });
    expect(byId("sk-0003")).toMatchObject({
      deliveryEvidence: null,
      deliveryVerified: false,
      status: "done",
    });
  });
});
