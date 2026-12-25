import { describe, expect, it, vi } from "vitest";

import { createForge, type ForgeRunner } from "./index.ts";

const repository = "owners/project";
const mergeSha = "b".repeat(40);
const otherSha = "c".repeat(40);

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

  it("reads a cancelled run as cancelled unless another run failed or still runs", () => {
    const check = (name: string, conclusion: string | null) => ({
      conclusion,
      head_sha: mergeSha,
      id: 1,
      name,
      status: conclusion === null ? "in_progress" : "completed",
    });
    const state = (...conclusions: (string | null)[]) => {
      const check_runs = conclusions.map((each, index) => check(`run-${index}`, each));
      const runner = vi
        .fn<ForgeRunner>()
        .mockReturnValueOnce(JSON.stringify({ check_runs }))
        .mockReturnValueOnce(JSON.stringify({ sha: mergeSha, statuses: [] }));
      return createForge(target, runner).readCi(mergeSha).state;
    };
    expect(state("success", "cancelled")).toBe("cancelled");
    expect(state("cancelled", null)).toBe("pending");
    expect(state("cancelled", null, "failure")).toBe("failed");
  });

  it("fails on any other GitHub conclusion than success or skipped", () => {
    for (const conclusion of ["neutral", "timed_out", "action_required"]) {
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

  it("refuses a repository that is not OWNER/REPO", () => {
    const runner = vi.fn<ForgeRunner>();
    for (const target of [{ repository: "group/sub/project" }, { repository: "owners/.." }]) {
      expect(() => createForge(target, runner)).toThrow("forge-target-invalid");
    }
    expect(runner).not.toHaveBeenCalled();
  });
});
