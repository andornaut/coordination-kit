import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { localGit } from "../core/git.ts";
import { scratchDirectory } from "../core/testFixtures.ts";
import { type AppDelivery, readAppWork } from "./appWork.ts";
import type { InventoryItem, WorkInventory } from "./inventory.ts";

const item: InventoryItem = {
  app: "ada",
  assignee: "ada-tech",
  blocked: true,
  closedAt: null,
  commit: null,
  id: "ada-0002",
  milestone: "in-progress",
  owner: "ada",
  started: true,
  title: "Faster map",
};
const NOTHING = { at: null, commit: null, tag: null };

/** A repository whose main has a commit for each of `subjects`. */
function repository(...subjects: string[]) {
  const checkout = realpathSync(scratchDirectory("app-work-"));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-C", checkout, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args],
      { encoding: "utf8" },
    ).trim();
  const commit = (subject: string): string => {
    git("commit", "-q", "--allow-empty", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const shas = subjects.map(commit);
  return { checkout, commit, git, shas };
}

const app = (id: string, checkout: string | null, main: string | null, reason: string | null) => ({
  app: id,
  checkout,
  crews: [id],
  main,
  name: id,
  path: checkout ?? `/${id}`,
  reason,
  status: reason === null ? ("available" as const) : ("unavailable" as const),
});

function read(
  checkout: string,
  main: string | null,
  deliveries: AppDelivery[] | null = [],
  inventory: Partial<WorkInventory> = {},
) {
  const { unread, work } = readAppWork(
    localGit(process.env),
    {
      apps: [app("ada", checkout, main, null)],
      items: [item, { ...item, id: "ada-0001", milestone: "done" }, { ...item, app: "eve" }],
      store: { status: "available" },
      ...inventory,
    },
    deliveries,
  );
  return { ada: work[0]!, unread, work };
}

const delivered = (lastDeployedSha: string | null): AppDelivery => ({
  app: "ada",
  deliveryMode: "scheduled",
  desiredState: "enabled",
  nextDelivery: "2026-12-26T00:00:00Z",
  outcome: { ci: "success", deployment: "success", lastDeployedSha, pushSha: "a".repeat(40) },
});

describe("the work of an app", () => {
  it("has the newest tag of main live, annotated or not, and later commits ship next", () => {
    const { checkout, commit, git, shas } = repository("One", "Two");
    git("tag", "-a", "-m", "First", "v1", shas[0]!);
    const main = commit("Three");
    const { ada, unread } = read(checkout, main);
    expect(unread).toEqual([]);
    expect(ada.live).toMatchObject({ commit: shas[0], tag: "v1" });
    expect(ada.shipsNext).toEqual(["Three", "Two"]);
    // Only its own open items.
    expect(ada.items).toEqual([
      {
        blocked: true,
        id: "ada-0002",
        milestone: "in-progress",
        session: "ada-tech",
        title: "Faster map",
      },
    ]);
    // A tag on a branch that is not merged is not live.
    git("switch", "-q", "-c", "side");
    commit("Side");
    git("tag", "v3");
    expect(read(checkout, main).ada.live?.tag).toBe("v1");
  });

  it("has the deployed commit live before any tag, and unknown when Delivery Kit did not answer", () => {
    const { checkout, git, shas } = repository("One", "Two");
    git("tag", "v2");
    const main = shas[1]!;
    const { ada } = read(checkout, main, [delivered(shas[0]!)]);
    expect(ada.live).toEqual({ at: null, commit: shas[0], tag: null });
    expect(ada.shipsNext).toEqual(["Two"]);
    expect(ada.delivery).toEqual({
      ci: "success",
      deployment: "success",
      mode: "scheduled",
      next: "2026-12-26T00:00:00Z",
      pushed: "a".repeat(40),
      state: "enabled",
    });
    expect(read(checkout, main, null).ada).toMatchObject({ live: null, shipsNext: null });
    // The deployed commit can be missing in the checkout.
    const missing = read(checkout, main, [delivered("b".repeat(40))]);
    expect(missing.unread).toMatchObject([{ app: "ada" }]);
    expect(missing.ada).toMatchObject({ branches: null, live: null });
  });

  it("lists the branches with commits that main lacks or with their own worktree", () => {
    const { checkout, commit, git, shas } = repository("One");
    git("branch", "merged");
    git("switch", "-q", "-c", "ahead");
    commit("Ahead");
    git("switch", "-q", "main");
    const worktree = join(checkout, "new");
    git("worktree", "add", "-q", "-b", "new", worktree);
    const { ada } = read(checkout, shas[0]!);
    expect([ada.live, ada.shipsNext]).toEqual([NOTHING, null]);
    expect(
      ada
        .branches!.map(({ ahead, branch, subject, worktree: at }) => [branch, ahead, at, subject])
        .sort(),
    ).toEqual([
      ["ahead", true, null, "Ahead"],
      ["new", false, worktree, "One"],
    ]);
  });

  it("is unknown for an app that cannot be read, and empty for one without a commit", () => {
    const { checkout } = repository();
    const { unread, work } = read(checkout, null, [], {
      apps: [app("ada", checkout, null, null), app("eve", null, null, "app-path-missing")],
      items: [],
    });
    expect(unread).toEqual([{ app: "eve", reason: "app-path-missing" }]);
    expect(work).toMatchObject([
      { app: "ada", branches: [], items: [], live: NOTHING },
      { app: "eve", branches: null, items: null, live: null },
    ]);
  });

  it("does not know the progress of an item without the store", () => {
    const { checkout, shas } = repository("One");
    const store = { reason: "journal-corrupt", status: "unavailable" } as const;
    expect(read(checkout, shas[0]!, [], { store }).ada.items).toEqual([
      { blocked: null, id: "ada-0002", milestone: null, session: null, title: "Faster map" },
    ]);
  });
});
