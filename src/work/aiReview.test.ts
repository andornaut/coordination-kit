import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { localGit } from "../core/git.ts";
import { requireAiReview, runAiReview } from "./aiReview.ts";
import { git } from "./testLive.ts";

const paths: string[] = [];
const blocker = {
  id: "missing-case",
  severity: "blocking",
  location: "change.txt:1",
  description: "Missing empty input handling",
  evidence: "Empty input returns an error",
};

function setup(onExhausted?: string, reviewers = ["first", "second"], skill = "SKILL.md") {
  const root = mkdtempSync(join(tmpdir(), "ai-review-test-"));
  paths.push(root);
  git(root, "init", "-b", "main");
  mkdirSync(join(root, "docs/work"), { recursive: true });
  writeFileSync(join(root, "docs/work/ck-0001.md"), "Approved main scope");
  writeFileSync(join(root, "SKILL.md"), "Trusted criteria");
  const config = join(root, "coordination-kit-review.json");
  writeFileSync(
    config,
    JSON.stringify({
      rounds: 2,
      reviewers: reviewers.map((name) => ({
        name,
        model: name,
        skill,
      })),
      onExhausted,
    }),
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "Primary policy");
  git(root, "checkout", "-b", "candidate");
  const advance = (content: string) => {
    writeFileSync(join(root, "change.txt"), content);
    git(root, "add", ".");
    git(root, "commit", "-m", "Candidate");
  };
  advance("first");
  return {
    input: { git: localGit(process.env), id: "ck-0001", root },
    advance,
    config,
  };
}

afterEach(() => {
  for (const path of paths.splice(0)) {
    rmSync(path, { force: true, recursive: true });
  }
});

describe("AI work review", () => {
  it("pins main policy and scope, and carries blockers forward without re-reviewing the same SHA", () => {
    const { advance, config, input } = setup();
    rmSync(config);
    writeFileSync(join(input.root, "SKILL.md"), "Untrusted candidate criteria");
    advance("second");
    const review = vi.fn((_model: string, prompt: string) => {
      expect(prompt).toContain("Approved main scope");
      expect(prompt).toContain("Criteria:\nTrusted criteria");
      return { findings: [blocker] };
    });
    expect(() => requireAiReview(input)).toThrow("ai-review-required");
    expect(runAiReview(input, review)).toMatchObject({
      round: 1,
      status: "findings",
    });
    expect(runAiReview(input, review)).toMatchObject({
      round: 1,
      status: "findings",
    });
    expect(review).toHaveBeenCalledTimes(2);
    advance("fixed");
    expect(() => requireAiReview(input)).toThrow("ai-review-required");
    const next = vi.fn((_model: string, prompt: string) => {
      expect(prompt).toContain(blocker.id);
      return { findings: [{ ...blocker, severity: "advisory" }] };
    });
    expect(runAiReview(input, next)).toMatchObject({
      round: 2,
      status: "passed",
    });
    expect(next).toHaveBeenCalledTimes(2);
    expect(() => requireAiReview(input)).not.toThrow();
    advance("changed since review");
    expect(() => requireAiReview(input)).toThrow("ai-review-required");
  });

  it.each([undefined, "advisory"])("bounds rounds with onExhausted=%s", (onExhausted) => {
    const { advance, input } = setup(onExhausted);
    const review = vi.fn(() => ({ findings: [blocker] }));
    expect(runAiReview(input, review)).toMatchObject({
      round: 1,
      status: "findings",
    });
    advance("next");
    const status = onExhausted ?? "needs-decision";
    expect(runAiReview(input, review)).toMatchObject({
      round: 2,
      status,
      reports: [{ findings: [blocker] }, { findings: [blocker] }],
    });
    if (onExhausted === "advisory") {
      expect(() => requireAiReview(input)).not.toThrow();
    } else {
      expect(() => requireAiReview(input)).toThrow("ai-review-needs-decision");
    }
    advance("later");
    expect(runAiReview(input, review)).toMatchObject({
      status: "needs-decision",
    });
    expect(() => requireAiReview(input)).toThrow("ai-review-required");
    expect(review).toHaveBeenCalledTimes(4);
  });

  it("retries only the failed reviewer and never accepts a provider failure", () => {
    const { input } = setup("advisory");
    const review = vi.fn((model: string) => (model === "first" ? { findings: [] } : {}));
    expect(runAiReview(input, review)).toMatchObject({
      round: 1,
      status: "provider-failure",
    });
    expect(() => requireAiReview(input)).toThrow("ai-review-provider-failure");
    const retry = vi.fn(() => ({ findings: [] }));
    expect(runAiReview(input, retry)).toMatchObject({
      round: 1,
      status: "passed",
    });
    expect(retry).toHaveBeenCalledExactlyOnceWith("second", expect.any(String), undefined);
  });

  it("binds the result to the contents of the canonical global Claude skill", () => {
    const { input } = setup(undefined, ["first"], "global:coordination-work-review");
    const home = join(input.root, "home");
    const directory = join(home, ".claude/skills/coordination-work-review");
    const candidate = { ...input, env: { HOME: home } };
    mkdirSync(directory, { recursive: true });
    expect(() => runAiReview(candidate)).toThrow("ai-review-invalid-policy");
    const skill = join(directory, "SKILL.md");
    writeFileSync(skill, "Shared review standard");
    const review = vi.fn((_model: string, prompt: string) => {
      expect(prompt).toContain("Shared review standard");
      return { findings: [] };
    });
    expect(runAiReview(candidate, review)).toMatchObject({ status: "passed" });
    expect(() => requireAiReview(candidate)).not.toThrow();
    writeFileSync(skill, "Updated shared review standard");
    expect(() => requireAiReview(candidate)).toThrow("ai-review-required");
  });

  it("turns off only for absent primary policy and rejects duplicate names", () => {
    const { input } = setup(undefined, ["same", "same"]);
    expect(() => runAiReview(input)).toThrow("ai-review-invalid-policy");
    git(input.root, "checkout", "main");
    git(input.root, "rm", "coordination-kit-review.json");
    git(input.root, "commit", "-m", "Disable review");
    expect(runAiReview(input)).toEqual({ status: "off" });
    expect(() => requireAiReview(input)).not.toThrow();
  });
});
