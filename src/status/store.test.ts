import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadLayout } from "../core/configuration/layout.ts";
import { systemGit } from "../core/git.ts";
import { clockAt, TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { Store } from "../store/db.ts";
import { recordEvidence } from "../store/work-records/work.ts";
import {
  workBlock,
  workCommit,
  workReady,
  workStart,
  workUnblock,
  workVerify,
} from "../work/live.ts";
import {
  commit,
  GAME,
  git,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  workFile,
} from "../work/testLive.ts";
import { collectInventory, type StatusItem } from "./collect.ts";

/** No forge on the remote: no CI to wait for. */
const NO_CI = () => Promise.resolve(undefined);

/** The inventory, its items limited to the app. */
function status(root: string, app = KIT) {
  const env = { PATH: process.env.PATH };
  const inventory = collectInventory({ git: systemGit(env), io: { env } }, root);
  return { ...inventory, items: inventory.items.filter((item) => item.app === app) };
}

function item(root: string, id: string): StatusItem {
  return status(root).items.find((entry) => entry.id === id)!;
}

describe("work inventory with store records", () => {
  it("reads store records as live state and prefers store evidence", () => {
    const fixture = liveFixture({
      kit: {
        "sk-0001": workFile("sk-0001", "Approved item", "approved"),
        "sk-0002": workFile("sk-0002", "Landed by Git", "approved"),
      },
    });
    commit(fixture.kit, "Implement sk-0002", { "src/a.ts": "a\n" });
    const merged = commit(fixture.kit, "Implement the other change", { "src/b.ts": "b\n" });
    const before = status(fixture.root);
    expect(before.store).toEqual({ status: "absent" });
    expect(item(fixture.root, "sk-0001")).toMatchObject({
      deliverySource: { deployment: null, landing: null },
      status: "approved",
      store: null,
    });
    expect(item(fixture.root, "sk-0002")).toMatchObject({
      delivery: { landing: { rule: "id" } },
      deliverySource: { deployment: null, landing: null },
      status: "approved",
    });

    const kit = live(fixture, IDS.kit);
    const input = itemOf(kit, KIT, "sk-0001");
    workStart(kit, input);
    expect(status(fixture.root).store).toEqual({ status: "available" });
    expect(item(fixture.root, "sk-0001")).toMatchObject({
      blocked: false,
      status: "in-progress",
      store: { owner: KIT, state: "started" },
    });
    workBlock(kit, input, { owner: "game-coordinator", reason: "Needs a release" });
    expect(item(fixture.root, "sk-0001")).toMatchObject({
      blocked: true,
      blocker: "Needs a release",
      owner: "game-coordinator",
    });
    workUnblock(kit, input);
    workCommit(kit, input, { sha: merged, stage: "merged" });
    expect(item(fixture.root, "sk-0001")).toMatchObject({
      blocked: false,
      deliverySource: { deployment: null, landing: "store" },
      status: "landed",
    });
    workCommit(kit, input, { ref: "release:v9.9.9", sha: merged, stage: "published" });
    const published = item(fixture.root, "sk-0001");
    expect(published).toMatchObject({
      deliveryEvidence: "deployed",
      deliverySource: { deployment: "store", landing: "store" },
      deliveryVerified: true,
      status: "deployed",
    });
    expect(published.delivery.landing).toMatchObject({ rule: "recorded-merge", sha: merged });
    expect(published.store?.evidence.map((entry) => entry.stage)).toEqual(["merged", "published"]);
  });

  it("keeps an open Ada the Navigator work item in progress when only gameplay specification history cites it", () => {
    const id = "ada-0303";
    const fixture = liveFixture({
      game: {
        [id]: workFile(id, "Implement the approved work", "approved"),
        "ada-0304": workFile("ada-0304", "An independently completed item", "approved"),
      },
    });
    const tech = live(fixture, IDS.tech);
    workStart(tech, itemOf(tech, GAME, id));
    const citation = commit(fixture.game, `Clarify gameplay dependencies for ${id}`, {
      "gameplay/economy.md": "Economy specification\n",
      "gameplay/ships.md": "Ship specification\n",
    });
    const completed = commit(fixture.game, "Complete a separate item", {
      "docs/work/ada-0304.md": workFile("ada-0304", "An independently completed item", "done"),
    });

    const entry = status(fixture.root, GAME).items.find((work) => work.id === id);
    expect(entry).toMatchObject({
      delivery: {
        deployed: null,
        heuristicDeployment: null,
        landing: { rule: "id", sha: citation },
      },
      deliverySource: { deployment: null, landing: null },
      deliveryVerified: null,
      status: "in-progress",
      store: { evidence: [], state: "started" },
      workFile: { status: "approved" },
    });

    // Deployment is recorded evidence for the exact revision, never a delivery runner's state.
    const done = itemOf(tech, GAME, "ada-0304");
    workCommit(tech, done, { sha: completed, stage: "deployed" });
    expect(status(fixture.root, GAME).items.find((work) => work.id === "ada-0304")).toMatchObject({
      deliveryEvidence: "deployed",
      deliverySource: { deployment: "store" },
      deliveryVerified: true,
    });

    commit(fixture.game, "Remove an obsolete path", { [`docs/work/${id}.md`]: null });
    expect(status(fixture.root, GAME).items.find((work) => work.id === id)).toMatchObject({
      id,
      status: "in-progress",
      store: { state: "started" },
      workFile: null,
    });
  });

  it("counts deployments that landed or closed before Coordination Kit 20 first wrote the store", async () => {
    const shipped = (id: string, title: string, state: string) =>
      workFile(id, title, state).replace(
        `status: ${state}`,
        `status: ${state}\nshipment: deployment`,
      );
    const fixture = liveFixture({
      kit: {
        "sk-0001": shipped("sk-0001", "Closed before the upgrade", "done"),
        "sk-0002": shipped("sk-0002", "Landed before the upgrade", "approved"),
        "sk-0003": shipped("sk-0003", "Landed after the upgrade", "approved"),
      },
    });
    const landed = commit(fixture.kit, "Implement the change", { "src/a.ts": "a\n" });
    // Without a store there is no history to trust.
    expect(item(fixture.root, "sk-0001")).toMatchObject({ deliveryVerified: false });

    // A journal an earlier release wrote: events and no upgrade marker.
    Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root)).close();
    const legacy = Store.open(TEST_CLOCK, join(fixture.root, ".coordination-kit", "coordination"));
    try {
      recordEvidence(
        legacy,
        { nativeId: IDS.kit, role: KIT },
        {
          evidenceRef: null,
          ref: { id: "sk-0002", repository: KIT },
          sha: landed,
          stage: "merged",
        },
      );
    } finally {
      legacy.close();
    }
    const history = { deliveryEvidence: "deployed", deliveryVerified: true };
    expect(item(fixture.root, "sk-0001")).toMatchObject({
      ...history,
      deliverySource: { deployment: "history" },
      status: "done",
    });
    expect(item(fixture.root, "sk-0002")).toMatchObject({
      ...history,
      deliverySource: { deployment: "history", landing: "store" },
      status: "deployed",
    });

    // The first Coordination Kit 20 write records the marker; later landings need a deployment.
    const upgradedAt = new Date(
      Date.parse(git(fixture.kit, "log", "-1", "--format=%cI")) + 1000,
    ).toISOString();
    const kit = { ...live(fixture, IDS.kit), clock: clockAt(upgradedAt) };
    const after = itemOf(kit, KIT, "sk-0003");
    workStart(kit, after);
    const later = commit(fixture.kit, "Implement sk-0003", { "src/b.ts": "b\n" });
    workCommit(kit, after, { sha: later, stage: "merged" });
    expect(item(fixture.root, "sk-0003")).toMatchObject({
      deliverySource: { deployment: null, landing: "store" },
      status: "landed",
    });
    await expect(workVerify(kit, after, NO_CI)).rejects.toThrow("work-shipment-unverified");
    expect(item(fixture.root, "sk-0001")).toMatchObject(history);
    await workVerify(kit, itemOf(kit, KIT, "sk-0002"), NO_CI);
    expect(item(fixture.root, "sk-0002")).toMatchObject({
      ...history,
      store: { state: "finished" },
    });
  });

  it("closes a finished superseded item and keeps its status without the work file", async () => {
    const fixture = liveFixture({
      kit: {
        "sk-0001": workFile("sk-0001", "Replaced item", "approved"),
        "sk-0002": workFile("sk-0002", "Successor", "approved", { supersedes: "sk-0001" }),
      },
    });
    const kit = live(fixture, IDS.kit, fixture.kit);
    const input = itemOf(kit, KIT, "sk-0001");
    workStart(kit, input);
    workReady(kit, input);
    commit(fixture.kit, "Supersede sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Replaced item", "superseded"),
    });
    await workVerify(kit, input, NO_CI);
    expect(item(fixture.root, "sk-0001")).toMatchObject({
      replacement: "sk-0002",
      status: "superseded",
      store: { finishedStatus: "superseded", state: "finished", successors: ["sk-0002"] },
    });
    commit(fixture.kit, "Remove sk-0001", { "docs/work/sk-0001.md": null });
    expect(item(fixture.root, "sk-0001")).toMatchObject({
      replacement: "sk-0002",
      status: "superseded",
      workFile: null,
    });
  });
});
