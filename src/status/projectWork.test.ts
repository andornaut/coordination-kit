import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { localGit } from "../core/git.ts";
import { scratchDirectory } from "../core/testFixtures.ts";
import type { InventoryItem, WorkInventory } from "./inventory.ts";
import { type ProjectDelivery, readProjectWork } from "./projectWork.ts";

const item: InventoryItem = {
  project: "ada",
  assignee: "ada-tech",
  blocked: true,
  closedAt: null,
  commit: null,
  id: "ada-0002",
  milestone: "in-progress",
  owner: "ada",
  plan: "written",
  pr: null,
  review: "missing",
  started: true,
  startedBy: null,
  title: "Faster map",
};
const NOTHING = { at: null, commit: null, tag: null };

/** A repository whose main has a commit for each of `subjects`. */
function repository(...subjects: string[]) {
  const checkout = realpathSync(scratchDirectory("project-work-"));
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

const project = (
  id: string,
  checkout: string | null,
  main: string | null,
  reason: string | null,
) => ({
  project: id,
  checkout,
  roles: [id],
  main,
  name: id,
  path: checkout ?? `/${id}`,
  reason,
  status: reason === null ? ("available" as const) : ("unavailable" as const),
});

function read(
  checkout: string,
  main: string | null,
  deliveries: ProjectDelivery[] | null = [],
  inventory: Partial<WorkInventory> = {},
) {
  const { unread, work } = readProjectWork(
    localGit(process.env),
    {
      projects: [project("ada", checkout, main, null)],
      items: [item, { ...item, id: "ada-0001", milestone: "done" }, { ...item, project: "eve" }],
      store: { status: "available" },
      warnings: [],
      ...inventory,
    },
    deliveries,
  );
  return { ada: work[0]!, unread, work };
}

const delivered = (lastDeployedSha: string | null): ProjectDelivery => ({
  project: "ada",
  deliveryMode: "scheduled",
  desiredState: "enabled",
  nextDelivery: "2026-12-26T00:00:00Z",
  outcome: { ci: "success", deployment: "success", lastDeployedSha, pushSha: "a".repeat(40) },
});

describe("the work of a project", () => {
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
        plan: "written",
        pr: null,
        review: "missing",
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
      gateFailed: false,
      mode: "scheduled",
      next: "2026-12-26T00:00:00Z",
      pushed: "a".repeat(40),
      state: "enabled",
    });
    const failed = read(checkout, main, [{ ...delivered(shas[0]!), gateFailed: true }]);
    expect(failed.ada.delivery).toMatchObject({ gateFailed: true });
    expect(read(checkout, main, null).ada).toMatchObject({ live: null, shipsNext: null });
    // The deployed commit can be missing in the checkout.
    const missing = read(checkout, main, [delivered("b".repeat(40))]);
    expect(missing.unread).toMatchObject([{ project: "ada" }]);
    expect(missing.ada).toMatchObject({ branches: null, live: null });
  });

  it("separates the pushed commits that are not live from those that ship next", () => {
    const { checkout, git, shas } = repository("Live", "Failed", "Docs", "Local");
    git("tag", "v1", shas[0]!);
    const pushed = (pushSha: string) => {
      const delivery = delivered(shas[0]!);
      const outcome = { ...delivery.outcome!, deployment: "skipped", pushSha };
      const { notLive, shipsNext } = read(checkout, shas[3]!, [{ ...delivery, outcome }]).ada;
      return { notLive, shipsNext };
    };
    // A skipped deployment does not make an earlier commit live.
    expect(pushed(shas[2]!)).toEqual({ notLive: ["Docs", "Failed"], shipsNext: ["Local"] });
    expect(pushed(shas[3]!).shipsNext).toEqual([]);
    expect(pushed(shas[0]!)).toEqual({ notLive: [], shipsNext: ["Local", "Docs", "Failed"] });
    // Without Delivery Kit everything after the tag ships next.
    expect(read(checkout, shas[3]!).ada).toMatchObject({
      notLive: [],
      shipsNext: ["Local", "Docs", "Failed"],
    });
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

  it("is unknown for a project that cannot be read, and empty for one without a commit", () => {
    const { checkout } = repository();
    const { unread, work } = read(checkout, null, [], {
      projects: [
        project("ada", checkout, null, null),
        project("eve", null, null, "project-path-missing"),
      ],
      items: [],
    });
    expect(unread).toEqual([{ project: "eve", reason: "project-path-missing" }]);
    expect(work).toMatchObject([
      { project: "ada", branches: [], items: [], live: NOTHING },
      { project: "eve", branches: null, items: null, live: null },
    ]);
  });

  it("does not know the progress of an item without the store", () => {
    const { checkout, shas } = repository("One");
    const store = { reason: "journal-corrupt", status: "unavailable" } as const;
    expect(read(checkout, shas[0]!, [], { store }).ada.items).toEqual([
      {
        blocked: null,
        id: "ada-0002",
        milestone: null,
        plan: "written",
        pr: null,
        review: "missing",
        session: null,
        title: "Faster map",
      },
    ]);
  });
});
