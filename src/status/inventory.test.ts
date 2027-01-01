import { createHash } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { GitError, type GitRunner, systemGit } from "../core/git.ts";
import { TEST_CLOCK } from "../core/testFixtures.ts";
import { journalRenames } from "../store/context.ts";
import { storePath } from "../store/db.ts";
import { workBlock, workClose, workTake } from "../work/live.ts";
import {
  ADDRESSES,
  commit,
  GAME,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  liveIo,
  workFile,
} from "../work/testLive.ts";
import {
  collectInventory,
  incomplete,
  type InventoryItem,
  inventoryStoreFailure,
} from "./inventory.ts";
import { readStoreWork, type StoreWorkSnapshot } from "./sources.ts";

/** No forge on the remote: no CI to wait for. */
const NO_CI = () => Promise.resolve(undefined);

function inventory(root: string, git: GitRunner = systemGit({ PATH: process.env.PATH })) {
  return collectInventory(git, root);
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
        "sg-0001": workFile("sg-0001", "Assigned to Tech", "approved", { role: "tech" }),
        "sg-0002": workFile("sg-0002", "Assigned to Art", "approved", { role: "art" }),
      },
      kit: {
        "sk-0001": workFile("sk-0001", "Proposed", "proposed"),
        "sk-0002": workFile("sk-0002", "Approved", "approved", { approved: "kit, 2026-11-01" }),
        "sk-0003": workFile("sk-0003", "Started", "approved"),
        "sk-0005": workFile("sk-0005", "Blocked", "approved"),
        "sk-0006": workFile("sk-0006", "Done in its file", "done"),
        "sk-0008": workFile("sk-0008", "Cancelled", "cancelled", { supersedes: "sk-0002" }),
        "sk-0009": workFile("sk-0009", "Replaced", "approved"),
        "sk-0010": workFile("sk-0010", "Successor", "approved", { supersedes: "sk-0009" }),
        "sk-0011": workFile("sk-0011", "Released", "done"),
        "sk-0012": workFile("sk-0012", "Removed after start", "approved"),
        "sk-0013": workFile("sk-0013", "Replaced by a taken proposal", "approved"),
        "sk-0014": workFile("sk-0014", "Taken proposal", "proposed", { supersedes: "sk-0013" }),
        "sk-0015": workFile("sk-0015", "Replaced by a proposal", "approved"),
        "sk-0016": workFile("sk-0016", "Proposal", "proposed", { supersedes: "sk-0015" }),
      },
    });
    const kit = live(fixture, IDS.kit, fixture.kit);
    const item = (id: string) => itemOf(kit, KIT, id);
    await Promise.all(
      ["sk-0003", "sk-0005", "sk-0012", "sk-0014"].map((id) => workTake(kit, item(id))),
    );
    await workBlock(kit, item("sk-0005"), { reason: "Waiting" });
    const released = await workClose(kit, item("sk-0011"), NO_CI);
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
        "sk-0005": "in-progress",
        "sk-0006": "done",
        "sk-0008": "cancelled",
        "sk-0009": "superseded",
        "sk-0010": "approved",
        "sk-0011": "done",
        "sk-0012": "in-progress",
        "sk-0013": "superseded",
        "sk-0014": "in-progress",
        "sk-0015": "approved",
        "sk-0016": "proposed",
      },
    );
    expect(items["sk-0005"]!.blocked).toBe(true);
    expect([items["sg-0001"]!.owner, items["sg-0002"]!.owner]).toEqual([
      ADDRESSES.tech,
      ADDRESSES.art,
    ]);
    expect(items["sk-0011"]).toEqual({
      project: KIT,
      assignee: null,
      blocked: false,
      closedAt: TEST_CLOCK().toISOString(),
      commit: released.record.commit,
      id: "sk-0011",
      milestone: "done",
      plan: null,
      pr: null,
      review: null,
      owner: KIT,
      started: false,
      startedBy: null,
      title: "Released",
    });
    // A file-only close has no recorded time; a record without its work file keeps its state.
    expect(items["sk-0006"]).toMatchObject({ closedAt: null, commit: null });
    expect(items["sk-0012"]).toMatchObject({
      assignee: KIT,
      owner: KIT,
      started: true,
      startedBy: null,
      title: null,
    });
    expect(inventory(fixture.root).projects.find(({ project }) => project === GAME)).toMatchObject({
      path: fixture.game,
      status: "available",
    });
  });

  it("reads each project in three Git calls and writes nothing", async () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "Item", "approved") } });
    const calls: string[] = [];
    const real = systemGit({ PATH: process.env.PATH });
    inventory(fixture.root, (cwd, args) => {
      calls.push(args[0]!);
      return real(cwd, args);
    });
    // For each project its tip, its branches, and its files.
    expect(calls.filter((command) => command === "grep")).toHaveLength(3);
    expect(calls.filter((command) => command === "for-each-ref")).toHaveLength(6);
    const before = fingerprint(fixture.base);
    const io = liveIo(fixture, fixture.root);
    expect(await main(io, ["--format=json", "work", "list", "--state", "closed"])).toBe(EXIT_OK);
    expect(fingerprint(fixture.base)).toEqual(before);
  });

  it("reports an unavailable checkout under its configured ID and lists the rest", async () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "Item", "approved") } });
    renameSync(fixture.game, join(fixture.base, "moved-checkout"));
    const io = liveIo(fixture, fixture.root);
    expect(await main(io, ["--format=json", "work", "list"])).toBe(EXIT_INVALID);
    expect(io.output().err).toBe("coordination-kit: game-coordinator: status-incomplete\n");
    const listed = JSON.parse(io.output().out);
    expect(listed.projects).toContainEqual(
      expect.objectContaining({ project: GAME, path: fixture.game, status: "unavailable" }),
    );
    expect(listed.items.map(({ id }: { id: string }) => id)).toEqual(["sk-0001"]);
  });
});

describe("work inventory problems", () => {
  it("claims no missing review when the store cannot be read", () => {
    const fixture = liveFixture({
      kit: { "sk-0001": workFile("sk-0001", "Item", "approved", { review: "required" }) },
    });
    const git = systemGit({ PATH: process.env.PATH });
    const review = (storeWork?: StoreWorkSnapshot) =>
      collectInventory(git, fixture.root, storeWork && { storeWork }).items.find(
        ({ id }) => id === "sk-0001",
      )!.review;
    expect(review()).toBe("missing");
    const state = { reason: "journal-corrupt", status: "unavailable" } as const;
    expect(review({ questions: [], records: new Map(), state, unread: [] })).toBeNull();
  });

  it("lists the other items when Git fails for the branch of one that passed review", async () => {
    const reviewed = (id: string) => workFile(id, "Item", "approved", { review: "required" });
    const fixture = liveFixture({
      kit: { "sk-0001": reviewed("sk-0001"), "sk-0002": reviewed("sk-0002") },
    });
    const kit = live(fixture, IDS.kit);
    await workTake(kit, itemOf(kit, KIT, "sk-0001"));
    const head = commit(fixture.kit, "Change", { "change.txt": "new\n" });
    const snapshot = readStoreWork(loadLayout(fixture.root));
    const [taken] = snapshot.records.values();
    const at = TEST_CLOCK().toISOString();
    const review = { at, base: head, findings: [], harness: "claude", head, paths: ["change.txt"] };
    const records = new Map(
      ["sk-0001", "sk-0002"].map((id) => [
        `${KIT}\n${id}`,
        { ...taken!, id, review: { ...review, verdict: "pass" as const } },
      ]),
    );
    const real = systemGit({ PATH: process.env.PATH });
    // As when the machine can start no more processes for a moment.
    const failing: GitRunner = (cwd, args) => {
      if (args.at(-1) === "refs/heads/sk-0001") {
        throw new GitError("git-unavailable: spawnSync git EAGAIN");
      }
      return real(cwd, args);
    };
    const { items, projects } = collectInventory(failing, fixture.root, {
      storeWork: { ...snapshot, records },
    });
    expect(items.map((item) => [item.id, item.review])).toEqual([
      ["sk-0001", "outdated"],
      ["sk-0002", "passed"],
    ]);
    expect(projects.every(({ status }) => status === "available")).toBe(true);
  });

  it("marks malformed committed work files unavailable instead of proposing defaults", () => {
    const valid = workFile("sk-0001", "Valid", "approved");
    for (const [body, reason] of [
      ["Just prose\n", "no front matter"],
      ["---\nid: sk-0001\nnot a field\n---\n", 'expected "key: value"'],
      [valid.replace("id: sk-0001", "id: sk-0009"), "id is sk-0009, not sk-0001"],
    ] as const) {
      const fixture = liveFixture({
        game: { "sg-0001": workFile("sg-0001", "Other", "approved", { role: "tech" }) },
        kit: { "sk-0001": body },
      });
      const report = inventory(fixture.root);
      const status = report.projects.find(({ project }) => project === KIT)!;
      expect(status).toMatchObject({
        status: "unavailable",
        reason: expect.stringContaining("work-file-invalid"),
      });
      expect(status.reason).toContain(reason);
      expect(report.items.filter(({ project }) => project === KIT)).toEqual([]);
      expect(report.items.filter(({ project }) => project === GAME)).toHaveLength(1);
      expect(incomplete(report)).toBe(true);
    }
  });

  it("marks summary read failures unavailable and retains record-only items", async () => {
    const fixture = liveFixture({
      kit: { "sk-0001": workFile("sk-0001", "Item", "approved") },
    });
    const kit = live(fixture, IDS.kit);
    await workTake(kit, itemOf(kit, KIT, "sk-0001"));
    commit(fixture.kit, "Remove the work file", { "docs/work/sk-0001.md": null });
    const checkout = realpathSync(fixture.kit);
    const real = systemGit({ PATH: process.env.PATH });
    const failing: GitRunner = (cwd, args) => {
      if (cwd === checkout && args[0] === "ls-tree" && args.includes("docs/summaries/README.md")) {
        throw new GitError("git-failed: fatal: summary read failed", 128);
      }
      return real(cwd, args);
    };
    const report = inventory(fixture.root, failing);
    expect(report.projects.find(({ project }) => project === KIT)).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("summary read failed"),
    });
    expect(report.projects.find(({ project }) => project === GAME)).toMatchObject({
      status: "available",
    });
    expect(report.items).toContainEqual(
      expect.objectContaining({
        id: "sk-0001",
        milestone: "in-progress",
        project: KIT,
        title: null,
      }),
    );
    expect(report[inventoryStoreFailure]).toBeUndefined();
    expect(incomplete(report)).toBe(true);

    commit(fixture.kit, "Invalid summary index", {
      "docs/summaries/README.md": "---\ncovers: not-an-id\n---\n",
    });
    const invalid = inventory(fixture.root);
    expect(invalid.projects.find(({ project }) => project === KIT)).toMatchObject({
      status: "unavailable",
      reason: expect.stringContaining("summary-index-invalid"),
    });
    expect(invalid.items).toContainEqual(
      expect.objectContaining({ id: "sk-0001", project: KIT, title: null }),
    );
    expect(incomplete(invalid)).toBe(true);
  });

  it("reports journal rename failures through inventory and check", async () => {
    const fixture = liveFixture({
      kit: { "sk-0001": workFile("sk-0001", "Item", "approved") },
    });
    const kit = live(fixture, IDS.kit);
    await workTake(kit, itemOf(kit, KIT, "sk-0001"));
    const layout = loadLayout(fixture.root);
    const snapshot = readStoreWork(layout);
    expect(snapshot.state.status).toBe("available");
    const former = "former-kit";
    const records = new Map(
      [...snapshot.records.values()].map((record) => {
        const changed = { ...record, repository: former };
        return [`${former}\n${changed.id}`, changed] as const;
      }),
    );
    writeFileSync(join(storePath(layout), "journal", "batches", "stray"), "");

    const report = collectInventory(systemGit({ PATH: process.env.PATH }), fixture.root, {
      storeWork: { ...snapshot, records },
    });
    expect(report.projects.length).toBeGreaterThan(0);
    for (const project of report.projects) {
      expect(project).toMatchObject({
        status: "unavailable",
        reason: expect.stringContaining("journal-corrupt"),
      });
    }
    expect(report.items).toContainEqual(
      expect.objectContaining({
        id: "sk-0001",
        milestone: "in-progress",
        project: former,
        title: null,
      }),
    );
    expect(report[inventoryStoreFailure]).toMatchObject({ code: "journal-corrupt" });
    expect(incomplete(report)).toBe(true);

    const renames = journalRenames(layout);
    expect(() => renames()).toThrow(expect.objectContaining({ code: "journal-corrupt" }));
    expect(() => renames()).toThrow(expect.objectContaining({ code: "journal-corrupt" }));
    const io = liveIo(fixture, fixture.root);
    expect(await main(io, ["--format=json", "check", "unknown"])).toBe(EXIT_REFUSED);
    expect(JSON.parse(io.output().err)).toMatchObject({ error: "journal-corrupt" });
  });
});
