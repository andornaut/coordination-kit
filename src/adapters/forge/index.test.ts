import { describe, expect, it, vi } from "vitest";

import { createForge, type ForgeRunner } from "./index.ts";

const hostname = "github.com";
const repository = "owners/project";
const branch = "review/example";
const base = "main";
const headSha = "a".repeat(40);
const mergeSha = "b".repeat(40);
const otherSha = "c".repeat(40);
const input = { base, body: "User-approved draft", head: branch, headSha, title: "Review changes" };

function githubReview(merged = false, head = headSha) {
  return {
    base: { ref: base, repo: { full_name: repository } },
    head: { ref: branch, repo: { full_name: repository }, sha: head },
    html_url: `https://${hostname}/${repository}/pull/8`,
    merge_commit_sha: mergeSha,
    merged,
    number: 8,
    state: merged ? "closed" : "open",
  };
}

const fixture = {
  branchPath: "repos/owners/project/branches/review%2Fexample",
  branchResponse: (commit = headSha) => ({ commit: { sha: commit }, name: branch }),
  command: "gh",
  createBody: { base, body: input.body, head: branch, title: input.title },
  mergeBody: { sha: headSha },
  query: "base=main&head=owners%3Areview%2Fexample&state=open",
  response: githubReview,
  reviews: "repos/owners/project/pulls",
} as const;

function argumentsFor(method: string, endpoint: string, input = false): string[] {
  return [
    "api",
    "--hostname",
    hostname,
    "--method",
    method,
    endpoint,
    ...(input ? ["--input", "-"] : []),
  ];
}

describe("GitHub review adapter", () => {
  const target = { repository };

  it("creates exactly one review for the current pushed head", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify(fixture.branchResponse()))
      .mockReturnValueOnce("[]")
      .mockReturnValueOnce(JSON.stringify(fixture.response()));
    expect(createForge(target, runner).create(input)).toMatchObject({
      base,
      head: branch,
      headSha,
      mergeSha: null,
      number: 8,
      state: "open",
    });
    expect(runner.mock.calls).toEqual([
      [fixture.command, argumentsFor("GET", fixture.branchPath), undefined],
      [
        fixture.command,
        argumentsFor("GET", `${fixture.reviews}?${fixture.query}&page=1&per_page=100`),
        undefined,
      ],
      [
        fixture.command,
        argumentsFor("POST", fixture.reviews, true),
        JSON.stringify(fixture.createBody),
      ],
    ]);
  });

  it("reuses an existing exact review and refuses an unrelated head", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify(fixture.branchResponse()))
      .mockReturnValueOnce(JSON.stringify([fixture.response()]))
      .mockReturnValueOnce(JSON.stringify(fixture.branchResponse(otherSha)));
    const forge = createForge(target, runner);
    expect(forge.create(input).number).toBe(8);
    expect(() => forge.create(input)).toThrow("forge-head-mismatch");
    expect(runner.mock.calls.map(([, args]) => args[4])).toEqual(["GET", "GET", "GET"]);
  });

  it("reconciles ambiguous creation through exact readback without repeating the POST", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify(fixture.branchResponse()))
      .mockReturnValueOnce("[]")
      .mockImplementationOnce(() => {
        throw new Error("untrusted diagnostic");
      })
      .mockReturnValueOnce(JSON.stringify([fixture.response()]));
    expect(createForge(target, runner).create(input).number).toBe(8);
    expect(runner.mock.calls.map(([, args]) => args[4])).toEqual(["GET", "GET", "POST", "GET"]);
  });

  it("does not report creation when readback cannot prove the expected head", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify(fixture.branchResponse()))
      .mockReturnValueOnce("[]")
      .mockReturnValueOnce("malformed")
      .mockReturnValueOnce(JSON.stringify([fixture.response(false, otherSha)]));
    expect(() => createForge(target, runner).create(input)).toThrow(/^forge-create-unconfirmed$/);
    expect(runner.mock.calls.map(([, args]) => args[4])).toEqual(["GET", "GET", "POST", "GET"]);
  });

  it("obtains the exact merge commit from the forge after the SHA-gated merge", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify(fixture.response()))
      .mockReturnValueOnce("{}")
      .mockReturnValueOnce(JSON.stringify(fixture.response(true)));
    expect(createForge(target, runner).merge({ base, headSha, number: 8 })).toMatchObject({
      mergeSha,
      state: "merged",
    });
    expect(runner.mock.calls).toEqual([
      [fixture.command, argumentsFor("GET", `${fixture.reviews}/8`), undefined],
      [
        fixture.command,
        argumentsFor("PUT", `${fixture.reviews}/8/merge`, true),
        JSON.stringify(fixture.mergeBody),
      ],
      [fixture.command, argumentsFor("GET", `${fixture.reviews}/8`), undefined],
    ]);
  });

  it("reads a manually merged review and declines to merge an unexpected head or base", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify(fixture.response(true)))
      .mockReturnValueOnce(JSON.stringify(fixture.response(false, otherSha)))
      .mockReturnValueOnce(JSON.stringify(fixture.response()));
    const forge = createForge(target, runner);
    expect(forge.read(8)).toMatchObject({ headSha, mergeSha, state: "merged" });
    expect(() => forge.merge({ base, headSha, number: 8 })).toThrow("forge-review-mismatch");
    expect(() => forge.merge({ base: "another-base", headSha, number: 8 })).toThrow(
      "forge-review-mismatch",
    );
    expect(runner.mock.calls.map(([, args]) => args[4])).toEqual(["GET", "GET", "GET"]);
  });
});

describe("configured merge methods", () => {
  const target = { repository };

  it("passes GitHub's explicit merge method with the SHA", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify(githubReview()))
      .mockReturnValueOnce("{}")
      .mockReturnValueOnce(JSON.stringify(githubReview(true)));
    const forge = createForge({ ...target, mergeMethod: "squash" }, runner);
    expect(forge.merge({ base, headSha, number: 8 }).mergeSha).toBe(mergeSha);
    expect(JSON.parse(runner.mock.calls[1]?.[2] ?? "{}")).toEqual({
      merge_method: "squash",
      sha: headSha,
    });
  });
});

describe("exact-commit CI runs", () => {
  const target = { repository };

  it("reads every GitHub check run and commit status, the latest of each name", () => {
    const run = (id: number, name: string, status: string, conclusion: string | null) => ({
      conclusion,
      head_sha: mergeSha,
      id,
      name,
      status,
    });
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(
        JSON.stringify({
          check_runs: [
            run(5, "build", "completed", "failure"),
            run(6, "build", "completed", "success"),
            run(7, "docs", "completed", "skipped"),
            run(9, "lint", "in_progress", null),
          ],
        }),
      )
      .mockReturnValueOnce(
        JSON.stringify({
          sha: mergeSha,
          statuses: [{ context: "deploy", id: 15, state: "success" }],
        }),
      );
    const forge = createForge(target, runner);
    expect(forge.readCi(mergeSha)).toEqual({
      runs: [
        { name: "build", state: "passed" },
        { name: "deploy", state: "passed" },
        { name: "docs", state: "passed" },
        { name: "lint", state: "pending" },
      ],
      sha: mergeSha,
      state: "pending",
    });
    expect(runner.mock.calls[0]?.[1][5]).toBe(
      `repos/${repository}/commits/${mergeSha}/check-runs?filter=all&page=1&per_page=100`,
    );
    expect(runner.mock.calls[1]?.[1][5]).toBe(
      `repos/${repository}/commits/${mergeSha}/status?page=1&per_page=100`,
    );
  });

  it("fails on any GitHub conclusion other than success or skipped", () => {
    for (const conclusion of ["neutral", "cancelled", "timed_out", "action_required"]) {
      const runner = vi
        .fn<ForgeRunner>()
        .mockReturnValueOnce(
          JSON.stringify({
            check_runs: [
              { conclusion, head_sha: mergeSha, id: 1, name: "build", status: "completed" },
            ],
          }),
        )
        .mockReturnValueOnce(JSON.stringify({ sha: mergeSha, statuses: [] }));
      const forge = createForge(target, runner);
      expect(forge.readCi(mergeSha).state, conclusion).toBe("failed");
    }
  });

  it("passes a commit without CI runs and rejects runs for a different commit", () => {
    const runner = vi
      .fn<ForgeRunner>()
      .mockReturnValueOnce(JSON.stringify({ check_runs: [] }))
      .mockReturnValueOnce(JSON.stringify({ sha: mergeSha, statuses: [] }))
      .mockReturnValueOnce(
        JSON.stringify({
          check_runs: [
            {
              conclusion: "success",
              head_sha: otherSha,
              id: 6,
              name: "build",
              status: "completed",
            },
          ],
        }),
      );
    const forge = createForge(target, runner);
    expect(forge.readCi(mergeSha)).toEqual({ runs: [], sha: mergeSha, state: "passed" });
    expect(() => forge.readCi(mergeSha)).toThrow("forge-response-invalid");
  });

  it("refuses a repository that is not OWNER/REPO and an unknown merge method", () => {
    const runner = vi.fn<ForgeRunner>();
    for (const target of [
      { repository: "group/sub/project" },
      { repository: "owners/.." },
      { mergeMethod: "fast-forward" as never, repository },
    ]) {
      expect(() => createForge(target, runner)).toThrow("forge-target-invalid");
    }
    expect(runner).not.toHaveBeenCalled();
  });
});
