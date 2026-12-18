import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, renameSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { type GitRunner, systemGit } from "../core/git.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { Store } from "../store/db.ts";
import { workBlock, workReady, workStart, workVerify } from "../work/live.ts";
import {
  commit,
  GAME,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  liveIo,
  ROLES,
  workFile,
} from "../work/testLive.ts";
import { collectInventory, type InventoryItem } from "./collect.ts";

/** No forge on the remote: no CI to wait for. */
const NO_CI = () => Promise.resolve(undefined);

function inventory(root: string, git: GitRunner = systemGit({ PATH: process.env.PATH })) {
  return collectInventory({ git, io: { env: { PATH: process.env.PATH } } }, root);
}

function byId(root: string): Record<string, InventoryItem> {
  return Object.fromEntries(inventory(root).items.map((item) => [item.id, item]));
}

/** Every path under `directory` with its type, mode, size, mtime and content digest. */
function fingerprint(directory: string): string[] {
  const rows: string[] = [];
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        rows.push(`d ${full} ${stat.mode} ${stat.mtimeMs}`);
        walk(full);
      } else if (stat.isSymbolicLink()) {
        rows.push(`l ${full} ${readlinkSync(full)}`);
      } else {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
        rows.push(`f ${full} ${stat.mode} ${stat.size} ${stat.mtimeMs} ${digest}`);
      }
    }
  };
  walk(directory);
  return rows;
}

describe("work inventory", () => {
  it("joins each work file on the default branch with its store record", async () => {
    const fixture = liveFixture({
      game: {
        "sg-0001": workFile("sg-0001", "Owned by its design area", "approved"),
        "sg-0002": workFile("sg-0002", "Assigned to Art", "approved", { owner: ROLES.art }),
      },
      kit: {
        "sk-0001": workFile("sk-0001", "Proposed", "proposed"),
        "sk-0002": workFile("sk-0002", "Approved", "approved", { approved: "kit, 2026-11-01" }),
        "sk-0003": workFile("sk-0003", "Started", "approved"),
        "sk-0004": workFile("sk-0004", "Ready", "approved"),
        "sk-0005": workFile("sk-0005", "Blocked", "approved"),
        "sk-0006": workFile("sk-0006", "Done in its file", "done"),
        "sk-0007": workFile("sk-0007", "Declined", "declined"),
        "sk-0008": workFile("sk-0008", "Cancelled", "cancelled"),
        "sk-0009": workFile("sk-0009", "Replaced", "approved"),
        "sk-0010": workFile("sk-0010", "Successor", "approved", { supersedes: "sk-0009" }),
        "sk-0011": workFile("sk-0011", "Released", "done"),
        "sk-0012": workFile("sk-0012", "Removed after start", "approved"),
      },
    });
    const kit = live(fixture, IDS.kit, fixture.kit);
    const item = (id: string) => itemOf(kit, KIT, id);
    for (const id of ["sk-0003", "sk-0004", "sk-0005", "sk-0012"]) {
      workStart(kit, item(id));
    }
    workReady(kit, item("sk-0004"));
    workBlock(kit, item("sk-0005"), { reason: "Waiting" });
    const released = await workVerify(kit, item("sk-0011"), NO_CI);
    // Uncommitted and index-only work files do not count: the inventory reads the default branch.
    commit(fixture.kit, "Remove sk-0012 and add an index page", {
      "docs/work/index/sk-9999.md": workFile("sk-9999", "Index page", "approved"),
      "docs/work/sk-0012.md": null,
    });

    const items = byId(fixture.root);
    expect(Object.fromEntries(Object.entries(items).map(([id, it]) => [id, it.milestone]))).toEqual(
      {
        "sg-0001": "approved",
        "sg-0002": "approved",
        "sk-0001": "proposed",
        "sk-0002": "approved",
        "sk-0003": "in-progress",
        "sk-0004": "ready",
        "sk-0005": "in-progress",
        "sk-0006": "done",
        "sk-0007": "declined",
        "sk-0008": "cancelled",
        "sk-0009": "superseded",
        "sk-0010": "approved",
        "sk-0011": "done",
        "sk-0012": "in-progress",
      },
    );
    expect(items["sk-0005"]!.blocked).toBe(true);
    expect([items["sg-0001"]!.owner, items["sg-0002"]!.owner]).toEqual([ROLES.tech, ROLES.art]);
    expect(items["sk-0011"]).toEqual({
      app: KIT,
      blocked: false,
      closedAt: TEST_CLOCK().toISOString(),
      commit: released.record.commit,
      id: "sk-0011",
      milestone: "done",
      owner: KIT,
      title: "Released",
      userOriginated: true,
    });
    // A file-only close has no recorded time; a record without its work file keeps its state.
    expect(items["sk-0006"]).toMatchObject({ closedAt: null, commit: null });
    expect(items["sk-0012"]).toMatchObject({ owner: KIT, title: null });
    expect(items["sk-0002"]!.userOriginated).toBe(false);
    expect(inventory(fixture.root).apps.find(({ app }) => app === GAME)).toMatchObject({
      path: fixture.game,
      status: "available",
    });
  });

  it("reads a closed item's commit from the stage evidence recorded before verify recorded it", () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "Legacy", "done") } });
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    const actor = { nativeId: IDS.kit, role: KIT };
    const ref = { id: "sk-0001", repository: KIT };
    store.transaction(() => {
      for (const stage of ["merged", "verified"]) {
        store.append({
          actor,
          key: `work.evidence:${stage}`,
          kind: "work.evidence",
          payload: { ...ref, sha, stage },
        });
      }
      store.append({
        actor,
        key: `work.finished:${KIT}:sk-0001`,
        kind: "work.finished",
        payload: { ...ref, owner: KIT },
      });
    });
    store.close();
    expect(byId(fixture.root)["sk-0001"]).toMatchObject({ commit: sha, milestone: "done" });
  });

  it("reads each app in two Git calls and writes nothing", async () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "Item", "approved") } });
    const calls: string[] = [];
    const real = systemGit({ PATH: process.env.PATH });
    inventory(fixture.root, (cwd, args) => {
      calls.push(args[0]!);
      return real(cwd, args);
    });
    // Two to resolve each checkout, then two to read it.
    expect(calls.filter((command) => command === "grep")).toHaveLength(3);
    expect(calls.filter((command) => command === "for-each-ref")).toHaveLength(3);
    const before = fingerprint(fixture.base);
    const io = liveIo(fixture, fixture.root);
    expect(await main(io, ["work", "list", "--state", "closed"])).toBe(EXIT_OK);
    expect(fingerprint(fixture.base)).toEqual(before);
  });

  it("reports an unavailable checkout under its configured ID and lists the rest", async () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "Item", "approved") } });
    renameSync(fixture.game, join(fixture.base, "moved-checkout"));
    const io = liveIo(fixture, fixture.root);
    expect(await main(io, ["work", "list"])).toBe(EXIT_INVALID);
    expect(io.output().err).toBe("coordination-kit: status-incomplete\n");
    const listed = JSON.parse(io.output().out);
    expect(listed.apps).toContainEqual(
      expect.objectContaining({ app: GAME, path: fixture.game, status: "unavailable" }),
    );
    expect(listed.items.map(({ id }: { id: string }) => id)).toEqual(["sk-0001"]);
  });
});
