import { describe, expect, it, vi } from "vitest";

import { type ForgeCi, ForgeError } from "../adapters/forge/index.ts";
import { GitError, type GitRunner, systemGit } from "../core/git.ts";
import { scratchDirectory } from "../core/testFixtures.ts";
import {
  CI_NO_RUNS_SETTLE_SECONDS,
  CI_POLL_SECONDS,
  type CiClock,
  ciReader,
  defaultBranchCi,
  laterCommits,
  waitForCi,
} from "./ci.ts";
import type { WorkContext } from "./context.ts";
import type { Project } from "./projects.ts";
import { commit, git } from "./testLive.ts";

const sha = "a".repeat(40);

function reading(state: ForgeCi["state"]): ForgeCi {
  return { runs: [{ name: "build", state }], sha, state };
}

/** A clock whose sleep advances it at once. */
function fakeClock(): CiClock & { slept: number[] } {
  let now = 0;
  const slept: number[] = [];
  return {
    now: () => now,
    sleep: (milliseconds) => {
      slept.push(milliseconds);
      now += milliseconds;
      return Promise.resolve();
    },
    slept,
  };
}

describe("the later commits of a released commit", () => {
  it("are those that were the default branch, not those of a topic branch merged into it", () => {
    const repo = scratchDirectory("later-");
    git(repo, "init", "-q", "-b", "main");
    const at = (name: string) => commit(repo, name, { [name]: name });
    const merge = (branch: string) => {
      git(repo, "checkout", "-q", "main");
      git(repo, "merge", "-q", "--no-ff", "-m", `Merge ${branch}`, branch);
      return git(repo, "rev-parse", "HEAD");
    };
    at("start");
    git(repo, "checkout", "-q", "-b", "item");
    const merged = at("merged item");
    at("more of its branch");
    git(repo, "checkout", "-q", "main");
    const linear = at("linear item");
    const first = merge("item");
    git(repo, "checkout", "-q", "-b", "topic");
    at("topic");
    git(repo, "checkout", "-q", "main");
    const between = at("between");
    const second = merge("topic");
    git(repo, "update-ref", "refs/remotes/origin/main", "main");
    const project = {
      branch: "main",
      checkout: repo,
      reason: null,
      remote: "origin",
      remotes: ["origin"],
    };
    const later = (sha: string) =>
      laterCommits(
        { git: systemGit(process.env) } as unknown as WorkContext,
        project as unknown as Project,
        sha,
      );
    expect(later(linear)).toEqual([first, between, second]);
    expect(later(merged)).toEqual([first, between, second]);
    expect(later(first)).toEqual([between, second]);
  });

  it("refuses with project-git-failed when Git cannot list them", async () => {
    const git: GitRunner = (_cwd, args) => {
      if (args[0] === "config") {
        return "https://github.com/example/sample.git\n";
      }
      throw new GitError("git-failed: fatal: bad revision", 128);
    };
    const project = {
      branch: "main",
      checkout: "/nowhere",
      reason: null,
      remote: "origin",
      remotes: ["origin"],
    } as unknown as Project;
    await expect(
      defaultBranchCi({ git } as unknown as WorkContext, project, sha, 0),
    ).rejects.toMatchObject({
      code: "project-git-failed",
      reason: "git-failed: fatal: bad revision",
    });
  });
});

describe("resolving the CI forge", () => {
  const project = (overrides: Partial<Project> = {}): Project =>
    ({
      branch: "main",
      checkout: "/checkout",
      reason: null,
      remote: "origin",
      remotes: ["origin"],
      ...overrides,
    }) as unknown as Project;
  const context = (git: GitRunner): WorkContext => ({ git }) as unknown as WorkContext;

  it("skips CI only for a confirmed absent remote or forge URL", async () => {
    const unused = vi.fn();
    await expect(
      defaultBranchCi(context(unused), project({ remote: null, remotes: [] }), sha, 0),
    ).resolves.toBeUndefined();
    expect(unused).not.toHaveBeenCalled();
    const missing: GitRunner = () => {
      throw new GitError("git-failed: fatal: missing", 1);
    };
    await expect(defaultBranchCi(context(missing), project(), sha, 0)).resolves.toBeUndefined();
  });

  it("refuses an unavailable project even when its remotes are empty", async () => {
    const git = vi.fn();
    const failed = project({
      checkout: null,
      gitFailed: true,
      reason: "git-failed: fatal: bad config",
      remote: null,
      remotes: [],
    });
    await expect(defaultBranchCi(context(git), failed, sha, 0)).rejects.toMatchObject({
      code: "project-git-failed",
      reason: "git-failed: fatal: bad config",
    });
    const missing = project({
      checkout: null,
      reason: "project-path-missing",
      remote: null,
      remotes: [],
    });
    await expect(defaultBranchCi(context(git), missing, sha, 0)).rejects.toMatchObject({
      code: "project-unavailable",
    });
    expect(git).not.toHaveBeenCalled();
  });

  it("refuses unexpected remote URL lookup failures as project Git failures", async () => {
    for (const failure of [
      new Error("missing"),
      new GitError("git-failed: fatal: bad config", 128),
    ]) {
      const git: GitRunner = () => {
        throw failure;
      };
      // eslint-disable-next-line no-await-in-loop
      await expect(defaultBranchCi(context(git), project(), sha, 0)).rejects.toMatchObject({
        code: "project-git-failed",
        reason: failure.message,
      });
    }
  });

  it("preserves an ambiguous remote refusal", async () => {
    const git = vi.fn();
    const ambiguous = project({ remote: null, remotes: ["origin", "upstream"] });
    await expect(defaultBranchCi(context(git), ambiguous, sha, 0)).rejects.toMatchObject({
      code: "remote-ambiguous",
      reason: "origin, upstream",
    });
    expect(git).not.toHaveBeenCalled();
  });
});

describe("waiting for CI", () => {
  it("reads the first later commit with runs when the commit itself has none", () => {
    const none = (commit: string): ForgeCi => ({ runs: [], sha: commit, state: "passed" });
    const withRuns = (...commits: string[]) =>
      vi.fn((commit: string) =>
        commits.includes(commit) ? { ...reading("passed"), sha: commit } : none(commit),
      );
    expect(ciReader(withRuns("b", "c"), sha, ["a", "b", "c"])()).toMatchObject({
      runs: [{ name: "build" }],
      sha: "b",
    });
    const own = withRuns(sha, "b");
    expect(ciReader(own, sha, ["b"])().sha).toBe(sha);
    expect(own).toHaveBeenCalledOnce();
    // A repeat reads the commit that had runs, or the newest one, not the whole range again.
    const read = withRuns("b");
    const again = ciReader(read, sha, ["a", "b", "c"]);
    again();
    read.mockClear();
    expect(again().sha).toBe("b");
    expect(read.mock.calls).toEqual([[sha], ["b"]]);
    const empty = withRuns();
    const later = ciReader(empty, sha, ["a", "b"]);
    expect(later()).toEqual(none(sha));
    empty.mockClear();
    expect(later()).toEqual(none(sha));
    expect(empty.mock.calls).toEqual([[sha], ["b"]]);
  });

  it("moves past commits whose runs failed or were cancelled to the first that passed", async () => {
    const states: Record<string, ForgeCi["state"]> = {};
    const read = vi.fn((commit: string): ForgeCi => {
      const state = states[commit];
      return state === undefined
        ? { runs: [], sha: commit, state: "passed" }
        : { ...reading(state), sha: commit };
    });
    const decided = () => {
      const { sha: commit, state } = ciReader(read, sha, ["a", "b", "c"])();
      return [commit, state];
    };
    Object.assign(states, { [sha]: "cancelled", b: "cancelled", c: "passed" });
    expect(decided()).toEqual(["c", "passed"]);
    Object.assign(states, { [sha]: "failed", b: "failed" });
    expect(decided()).toEqual(["c", "passed"]);
    states.c = "pending";
    expect(decided()).toEqual(["c", "pending"]);
    // Without one that passed, the first failed commit is the reading.
    states.c = "cancelled";
    expect(decided()).toEqual([sha, "failed"]);
    states[sha] = "cancelled";
    expect(decided()).toEqual(["b", "failed"]);
    // Without a failed one the first cancelled commit is the reading.
    Object.assign(states, { [sha]: "cancelled", b: "cancelled", c: "cancelled" });
    expect(decided()).toEqual([sha, "cancelled"]);
    delete states[sha];
    expect(decided()).toEqual(["b", "cancelled"]);
    // Runs cancelled while they are waited for give way to a later commit.
    states.b = "pending";
    states.c = "passed";
    const waiting = ciReader(read, sha, ["a", "b", "c"]);
    expect(waiting()).toMatchObject({ sha: "b", state: "pending" });
    states.b = "cancelled";
    expect(waiting()).toMatchObject({ sha: "c", state: "passed" });
    // The wait ends at once when only cancelled runs are left.
    const clock = fakeClock();
    expect(await waitForCi(clock, 600, ciReader(read, sha, ["b"]))).toMatchObject({
      sha: "b",
      state: "cancelled",
    });
    expect(clock.slept).toEqual([]);
  });

  it("reads again while a run is pending and returns once every run has finished", async () => {
    const clock = fakeClock();
    const read = vi
      .fn<() => ForgeCi>()
      .mockReturnValueOnce(reading("pending"))
      .mockReturnValueOnce(reading("pending"))
      .mockReturnValueOnce(reading("failed"));
    expect(await waitForCi(clock, 600, read)).toEqual(reading("failed"));
    expect(clock.slept).toEqual([CI_POLL_SECONDS * 1000, CI_POLL_SECONDS * 1000]);
  });

  it("returns the pending reading when the wait ends, and reads once with no wait", async () => {
    const clock = fakeClock();
    const read = vi.fn(() => reading("pending"));
    expect(await waitForCi(clock, CI_POLL_SECONDS * 2, read)).toEqual(reading("pending"));
    expect(read).toHaveBeenCalledTimes(3);
    read.mockClear();
    expect(await waitForCi(fakeClock(), 0, read)).toEqual(reading("pending"));
    expect(read).toHaveBeenCalledOnce();
  });

  it("keeps a commit without runs pending until the settle time, unless the wait is 0", async () => {
    const none: ForgeCi = { runs: [], sha, state: "passed" };
    const clock = fakeClock();
    const read = vi.fn(() => none);
    expect(await waitForCi(clock, 600, read)).toEqual(none);
    expect(clock.now()).toBe(CI_NO_RUNS_SETTLE_SECONDS * 1000);
    expect(read).toHaveBeenCalledTimes(CI_NO_RUNS_SETTLE_SECONDS / CI_POLL_SECONDS + 1);
    // Runs that appear during the settle time are waited for as usual.
    const appears = vi
      .fn<() => ForgeCi>()
      .mockReturnValueOnce(none)
      .mockReturnValueOnce(reading("pending"))
      .mockReturnValueOnce(reading("failed"));
    expect(await waitForCi(fakeClock(), 600, appears)).toEqual(reading("failed"));
    // A wait shorter than the settle time ends pending; 0 reads once and passes.
    expect(await waitForCi(fakeClock(), CI_POLL_SECONDS, () => none)).toEqual({
      ...none,
      state: "pending",
    });
    expect(await waitForCi(fakeClock(), 0, () => none)).toEqual(none);
  });

  it("gives up after three failed requests in a row and throws other forge errors", async () => {
    const failed = () => {
      throw new ForgeError("forge-request-failed");
    };
    // A good read resets the count: two failures, a pending read, two failures, then a pass.
    const read = vi.fn<() => ForgeCi>();
    for (const step of [failed, failed, () => reading("pending"), failed, failed]) {
      read.mockImplementationOnce(step);
    }
    read.mockReturnValueOnce(reading("passed"));
    expect(await waitForCi(fakeClock(), 6000, read)).toEqual(reading("passed"));
    const always = vi.fn<() => ForgeCi>(failed);
    const clock = fakeClock();
    await expect(waitForCi(clock, 6000, always)).rejects.toThrow("forge-request-failed");
    expect(always).toHaveBeenCalledTimes(3);
    expect(clock.slept).toHaveLength(2);
    await expect(waitForCi(fakeClock(), CI_POLL_SECONDS, failed)).rejects.toThrow(
      "forge-request-failed",
    );
    const invalid = () => {
      throw new ForgeError("forge-response-invalid");
    };
    await expect(waitForCi(fakeClock(), 600, invalid)).rejects.toThrow("forge-response-invalid");
  });
});
