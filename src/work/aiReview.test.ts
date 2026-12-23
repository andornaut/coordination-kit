import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

function setup(
  advisory = false,
  reviewers = ["first", "second"],
  skill = "SKILL.md",
  model?: unknown,
) {
  const root = mkdtempSync(join(tmpdir(), "ai-review-test-"));
  paths.push(root);
  git(root, "init", "-b", "main");
  mkdirSync(join(root, "docs/work"), { recursive: true });
  writeFileSync(join(root, "docs/work/ck-0001.md"), "Approved main scope");
  writeFileSync(join(root, "SKILL.md"), "Trusted criteria");
  const config = join(root, "coordination-kit.json");
  writeFileSync(
    config,
    JSON.stringify({
      review: [
        {
          type: "ai",
          blockOnFail: !advisory,
          runByDefault: true,
          maxRounds: 2,
          reviewers: reviewers.map((name) => ({
            name,
            model: model ?? { codex: name },
            skill,
          })),
        },
      ],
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
    input: {
      // A Codex session reviews unless a test names another caller.
      env: { CODEX_THREAD_ID: "fixture-thread", PATH: process.env.PATH } as NodeJS.ProcessEnv,
      git: localGit(process.env),
      id: "ck-0001",
      root,
      target: "refs/heads/main",
      workFile: "docs/work/ck-0001.md",
    },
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
  it("refuses Mistral AI review before invoking any provider", () => {
    const { input } = setup();
    const provider = vi.fn(() => ({ findings: [] }));
    expect(() => runAiReview({ ...input, env: { VIBE_SESSION: "1" } }, provider)).toThrow(
      "caller-unbound",
    );
    expect(() =>
      runAiReview({ ...input, env: {}, leadHarness: () => "mistral" }, provider),
    ).toThrow("ai-review-harness-unsupported");
    expect(provider).not.toHaveBeenCalled();
  });

  it("inherits the project default and honors both item overrides", () => {
    const { config, input } = setup();
    const item = input;
    const required = { ...item, override: "required" as const };
    const off = { ...item, override: "off" as const };
    const provider = vi.fn(() => ({ findings: [] }));
    const onMain = (change: () => void) => {
      git(input.root, "checkout", "main");
      change();
      git(input.root, "add", "-A");
      git(input.root, "commit", "-m", "Policy");
      git(input.root, "checkout", "candidate");
    };
    onMain(() => rmSync(config));
    expect(() => requireAiReview(item)).not.toThrow();
    expect(() => requireAiReview(required)).toThrow("ai-review-policy-missing");

    onMain(() => writeFileSync(config, JSON.stringify({ review: [] })));
    expect(runAiReview(item, provider)).toEqual({ status: "off" });
    expect(() => requireAiReview(required)).toThrow("ai-review-policy-missing");

    const configure = (runByDefault: boolean) =>
      onMain(() =>
        writeFileSync(
          config,
          JSON.stringify({
            review: [
              {
                type: "ai",
                blockOnFail: true,
                runByDefault,
                reviewers: [
                  { model: { codex: "fixture" }, name: "correctness", skill: "SKILL.md" },
                ],
                maxRounds: 1,
              },
            ],
          }),
        ),
      );
    configure(false);
    expect(() => requireAiReview(item)).not.toThrow();
    expect(() => requireAiReview(required)).toThrow("ai-review-required");
    expect(runAiReview(off, provider)).toEqual({ status: "off" });
    expect(provider).not.toHaveBeenCalled();

    configure(true);
    expect(() => requireAiReview(item)).toThrow("ai-review-required");
    expect(() => requireAiReview(off)).not.toThrow();
    expect(runAiReview(required, provider)).toMatchObject({ status: "passed" });
    expect(() => requireAiReview(required)).not.toThrow();
  });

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

  it.each([true, false])("bounds rounds with blockOnFail=%s", (blockOnFail) => {
    const { advance, input } = setup(!blockOnFail);
    const review = vi.fn(() => ({ findings: [blocker] }));
    expect(runAiReview(input, review)).toMatchObject({
      round: 1,
      status: "findings",
    });
    advance("next");
    const status = blockOnFail ? "needs-decision" : "advisory";
    expect(runAiReview(input, review)).toMatchObject({
      round: 2,
      status,
      reports: [{ findings: [blocker] }, { findings: [blocker] }],
    });
    if (!blockOnFail) {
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
    const { input } = setup(true);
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
    expect(retry).toHaveBeenCalledExactlyOnceWith("second", expect.any(String), input.env);
  });

  it("binds the result to the contents of the canonical global Claude skill", () => {
    const { input } = setup(undefined, ["first"], "work-review");
    const home = join(input.root, "home");
    const directory = join(home, ".claude/skills/work-review");
    const candidate = { ...input, env: { ...input.env, HOME: home } };
    mkdirSync(directory, { recursive: true });
    expect(() => runAiReview(candidate)).toThrow("ai-review-policy-invalid");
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

  it("reads a global skill whose folder links to the shared skills folder", () => {
    const { input } = setup(undefined, ["first"], "work-review");
    const home = join(input.root, "home");
    const candidate = { ...input, env: { ...input.env, HOME: home } };
    const shared = join(home, ".agents/skills/work-review");
    const link = join(home, ".claude/skills/work-review");
    mkdirSync(shared, { recursive: true });
    mkdirSync(dirname(link), { recursive: true });
    writeFileSync(join(shared, "SKILL.md"), "Linked review standard");
    symlinkSync(shared, link);
    const review = vi.fn((_model: string, prompt: string) => {
      expect(prompt).toContain("Linked review standard");
      return { findings: [] };
    });
    expect(runAiReview(candidate, review)).toMatchObject({ status: "passed" });
    // A link to a missing target or to a file is still refused.
    rmSync(link);
    symlinkSync(join(home, "missing"), link);
    expect(() => requireAiReview(candidate)).toThrow(
      "global skill work-review is not installed at ~/.claude/skills/work-review/SKILL.md",
    );
    rmSync(link);
    symlinkSync(join(shared, "SKILL.md"), link);
    expect(() => requireAiReview(candidate)).toThrow("global skill work-review is not a folder");
  });

  it("turns off only for absent primary policy and rejects duplicate names", () => {
    const { input } = setup(undefined, ["same", "same"]);
    expect(() => runAiReview(input)).toThrow(
      /ai-review-policy-invalid: coordination-kit\.json on refs\/heads\/main: \/review/u,
    );
    git(input.root, "checkout", "main");
    git(input.root, "rm", "coordination-kit.json");
    git(input.root, "commit", "-m", "Disable review");
    expect(runAiReview(input)).toEqual({ status: "off" });
    expect(() => requireAiReview(input)).not.toThrow();
  });
});

describe("candidate diff", () => {
  it("says whether an unusable diff is empty or over the limit", () => {
    const large = setup();
    large.advance("x".repeat(250_001));
    const provider = vi.fn(() => ({ findings: [] }));
    expect(() => runAiReview(large.input, provider)).toThrow(
      expect.objectContaining({
        code: "ai-review-diff-unavailable",
        reason: expect.stringMatching(
          /^the candidate's diff has \d+ characters, over the limit of 250000$/u,
        ),
      }),
    );
    const empty = setup();
    git(empty.input.root, "rm", "-q", "change.txt");
    git(empty.input.root, "commit", "-q", "-m", "Revert");
    expect(() => runAiReview(empty.input, provider)).toThrow(
      expect.objectContaining({
        code: "ai-review-diff-unavailable",
        reason: "the candidate's diff against its base is empty",
      }),
    );
    expect(provider).not.toHaveBeenCalled();
  });
});

describe("review policy and scope", () => {
  it("reads the policy and the work file on the given default branch and work file path", () => {
    const { input } = setup(undefined, ["first"]);
    git(input.root, "checkout", "main");
    mkdirSync(join(input.root, "app"));
    git(input.root, "mv", "docs", "app/docs");
    git(input.root, "commit", "-m", "Move the app");
    git(input.root, "branch", "-m", "main", "trunk");
    git(input.root, "checkout", "candidate");
    git(input.root, "rebase", "-q", "trunk");
    const review = vi.fn((_model: string, prompt: string) => {
      expect(prompt).toContain("Approved main scope");
      return { findings: [] };
    });
    // The old fixed ref reads no policy, so the review would be off.
    expect(runAiReview(input, review)).toEqual({ status: "off" });
    const trunk = { ...input, target: "refs/heads/trunk", workFile: "app/docs/work/ck-0001.md" };
    expect(() => requireAiReview(trunk)).toThrow("ai-review-required");
    expect(runAiReview(trunk, review)).toMatchObject({ status: "passed" });
    expect(() => requireAiReview(trunk)).not.toThrow();
    expect(() => runAiReview({ ...trunk, workFile: "docs/work/ck-0001.md" })).toThrow(
      "ai-review-scope-unavailable: docs/work/ck-0001.md on refs/heads/trunk is missing",
    );
  });

  it("names the cause of an unusable policy", () => {
    const { config, input } = setup(undefined, ["first"], "skills/review/SKILL.md");
    const onMain = (change: () => void) => {
      git(input.root, "checkout", "main");
      change();
      git(input.root, "add", "-A");
      git(input.root, "commit", "-m", "Policy");
      git(input.root, "checkout", "candidate");
    };
    expect(() => runAiReview(input)).toThrow(
      "ai-review-policy-invalid: reviewer first skill skills/review/SKILL.md is missing on refs/heads/main",
    );
    onMain(() => {
      mkdirSync(join(input.root, "skills/review"), { recursive: true });
      writeFileSync(join(input.root, "skills/review/SKILL.md"), " \n");
    });
    expect(() => runAiReview(input)).toThrow(
      "ai-review-policy-invalid: reviewer first skill skills/review/SKILL.md is empty",
    );
    onMain(() => writeFileSync(config, "{"));
    expect(() => runAiReview(input)).toThrow(
      "ai-review-policy-invalid: coordination-kit.json on refs/heads/main is not valid JSON",
    );
    onMain(() => writeFileSync(config, "[]"));
    expect(() => runAiReview(input)).toThrow(
      "ai-review-policy-invalid: coordination-kit.json on refs/heads/main is not a JSON object",
    );
    // A slug names a global skill only, even when the checkout tracks a file of that name.
    const global = setup(undefined, ["first"], "absent-review");
    git(global.input.root, "checkout", "main");
    writeFileSync(join(global.input.root, "absent-review"), "Project criteria");
    git(global.input.root, "add", ".");
    git(global.input.root, "commit", "-m", "Project file named like the skill");
    git(global.input.root, "checkout", "candidate");
    const absent = { ...global.input, env: { ...global.input.env, HOME: global.input.root } };
    expect(() => runAiReview(absent)).toThrow(
      "ai-review-policy-invalid: global skill absent-review is not installed at " +
        "~/.claude/skills/absent-review/SKILL.md",
    );
  });

  it("reads a root file without an extension as ./NAME and refuses the global: prefix", () => {
    const { config, input } = setup(undefined, ["first"], "./criteria");
    git(input.root, "checkout", "main");
    writeFileSync(join(input.root, "criteria"), "Root criteria");
    git(input.root, "add", ".");
    git(input.root, "commit", "-m", "Root criteria");
    git(input.root, "checkout", "candidate");
    const review = vi.fn((_model: string, prompt: string) => {
      expect(prompt).toContain("Criteria:\nRoot criteria");
      return { findings: [] };
    });
    expect(runAiReview(input, review)).toMatchObject({ status: "passed" });
    for (const [skill, problem] of [
      ["global:work-review", "must be a global skill slug or a relative path"],
      ["../outside.md", "must be a global skill slug or a relative path"],
    ] as const) {
      git(input.root, "checkout", "main");
      const policy = JSON.parse(readFileSync(config, "utf8"));
      policy.review[0].reviewers[0].skill = skill;
      writeFileSync(config, JSON.stringify(policy));
      git(input.root, "commit", "-qam", "Change the skill");
      git(input.root, "checkout", "candidate");
      expect(() => runAiReview(input, review)).toThrow(
        `ai-review-policy-invalid: coordination-kit.json on refs/heads/main: /review/0/reviewers/0/skill: ${problem}`,
      );
    }
  });

  it("refuses a reviewer's string model", () => {
    const { input } = setup(undefined, ["first"], undefined, "gpt-6.3-astra");
    expect(() => runAiReview(input)).toThrow(
      "ai-review-policy-invalid: coordination-kit.json on refs/heads/main: " +
        "/review/0/reviewers/0/model: must be an object",
    );
  });

  it("reports a failed reviewer's stderr without URL credentials", () => {
    const { input } = setup(undefined, ["first"]);
    writeFileSync(
      join(input.root, "codex"),
      [
        `#!${process.execPath}`,
        'process.stderr.write("banner\\nfatal: https://user:secret-value@example.invalid/repo failed\\n");',
        "process.exit(1);",
      ].join("\n"),
      { mode: 0o700 },
    );
    const result = runAiReview({ ...input, env: { ...input.env, PATH: input.root } });
    expect(result).toMatchObject({
      reports: [
        {
          error: "codex-failed",
          name: "first",
          reason: "banner fatal: https://example.invalid/repo failed",
        },
      ],
      status: "provider-failure",
    });
    expect(JSON.stringify(result)).not.toContain("secret-value");
    expect(runAiReview(input, () => ({}))).toMatchObject({
      reports: [
        { error: "invalid-report", name: "first", reason: "the report has no valid findings" },
      ],
    });
  });
});

describe("exact review inputs", () => {
  it("ignores replacement refs for policy, scope and candidate from a subdirectory", () => {
    const { advance, input } = setup(undefined, ["first"]);
    const base = git(input.root, "rev-parse", "main");
    const head = git(input.root, "rev-parse", "HEAD");
    rmSync(join(input.root, "coordination-kit.json"));
    writeFileSync(join(input.root, "docs/work/ck-0001.md"), "Replacement scope");
    advance("replacement");
    const replacement = git(input.root, "rev-parse", "HEAD");
    git(input.root, "reset", "-q", "--soft", head);
    git(input.root, "replace", base, replacement);
    git(input.root, "replace", head, replacement);
    const nested = { ...input, root: join(input.root, "docs") };
    expect(() => requireAiReview(nested)).toThrow("ai-review-required");
    const review = vi.fn((_model: string, prompt: string) => {
      expect(prompt).toContain("Approved main scope");
      expect(prompt).toContain("+first");
      expect(prompt).not.toContain("+replacement");
      return { findings: [] };
    });
    expect(runAiReview(nested, review)).toMatchObject({ base, sha: head, status: "passed" });
    expect(() => requireAiReview(input)).not.toThrow();
  });

  it("starts a fresh budget and omits stale blockers after an approved scope change", () => {
    const { advance, input } = setup(undefined, ["first"]);
    const review = () => ({ findings: [blocker] });
    runAiReview(input, review);
    advance("second");
    expect(runAiReview(input, review)).toMatchObject({ status: "needs-decision" });
    git(input.root, "checkout", "-q", "main");
    writeFileSync(join(input.root, "docs/work/ck-0001.md"), "Revised approval");
    git(input.root, "commit", "-qam", "Revise the scope");
    git(input.root, "checkout", "-q", "candidate");
    const fresh = vi.fn((_model: string, prompt: string) => {
      expect(prompt).not.toContain(blocker.id);
      return { findings: [] };
    });
    expect(runAiReview(input, fresh)).toMatchObject({ status: "passed", round: 1 });
  });
});

describe("review harness", () => {
  const model = { codex: "gpt-6.3-astra", claude: "opus" };
  it("binds READY to the model of the caller's harness, else of the lead's harness", () => {
    const { config, input } = setup(undefined, ["first"], undefined, model);
    const caller = {
      ...input,
      env: { CODEX_THREAD_ID: "child" },
      leadHarness: () => "claude" as const,
    };
    const review = vi.fn(() => ({ findings: [] }));
    runAiReview(caller, review);
    expect(review).toHaveBeenCalledExactlyOnceWith(model.codex, expect.any(String), caller.env);
    const operator = { ...caller, env: {} };
    expect(() => requireAiReview(operator)).toThrow("ai-review-required");
    runAiReview(operator, review);
    expect(review).toHaveBeenLastCalledWith(model.claude, expect.any(String), operator.env);
    git(input.root, "checkout", "main");
    writeFileSync(
      config,
      JSON.stringify({
        review: [
          {
            type: "ai",
            blockOnFail: true,
            runByDefault: true,
            reviewers: [
              { name: "first", model: { ...model, codex: "updated" }, skill: "SKILL.md" },
            ],
            maxRounds: 2,
          },
        ],
      }),
    );
    git(input.root, "commit", "-am", "Update Codex model");
    git(input.root, "checkout", "candidate");
    expect(() => requireAiReview(caller)).toThrow("ai-review-required");
    expect(() => requireAiReview(operator)).not.toThrow();
  });

  it("requires valid models and a caller or lead harness", () => {
    for (const invalid of [{}, { ...model, claude: "" }, { ...model, other: "extra" }]) {
      const { input } = setup(undefined, ["first"], undefined, invalid);
      expect(() => runAiReview({ ...input, env: { CODEX_THREAD_ID: "child" } })).toThrow(
        "ai-review-policy-invalid",
      );
    }
    const { input } = setup(undefined, ["first"], undefined, model);
    expect(() => runAiReview({ ...input, env: {} })).toThrow("session-required");
    expect(() =>
      runAiReview({ ...input, env: { CODEX_THREAD_ID: "child", CLAUDE_CODE_SESSION_ID: "other" } }),
    ).toThrow("caller-ambiguous");
  });

  it("runs only the reviewers whose model names the review's harness", () => {
    const { config, input } = setup();
    const astra = "gpt-6.3-astra";
    git(input.root, "checkout", "main");
    writeFileSync(join(input.root, "security.md"), "Security criteria");
    writeFileSync(join(input.root, "tests.md"), "Test criteria");
    writeFileSync(
      config,
      JSON.stringify({
        review: [
          {
            type: "ai",
            blockOnFail: true,
            runByDefault: true,
            maxRounds: 2,
            reviewers: [
              { name: "correctness", model: { codex: astra, claude: "opus" }, skill: "SKILL.md" },
              { name: "security", model: { claude: "opus" }, skill: "security.md" },
              { name: "tests", model: { codex: astra }, skill: "tests.md" },
            ],
          },
        ],
      }),
    );
    git(input.root, "add", ".");
    git(input.root, "commit", "-m", "Harness reviewers");
    git(input.root, "checkout", "candidate");
    const claude = { ...input, env: { CLAUDE_CODE_SESSION_ID: "session" } };
    const codex = { ...input, env: { CODEX_THREAD_ID: "thread" } };
    const review = vi.fn<(model: string, prompt: string) => unknown>(() => ({ findings: [] }));
    expect(runAiReview(claude, review)).toMatchObject({
      reports: [{ name: "correctness" }, { name: "security" }],
      reviewers: [
        { harness: "claude", model: "opus", name: "correctness" },
        { harness: "claude", model: "opus", name: "security" },
      ],
      status: "passed",
    });
    expect(() => requireAiReview(claude)).not.toThrow();
    expect(() => requireAiReview(codex)).toThrow("ai-review-required");
    expect(runAiReview(codex, review)).toMatchObject({
      reports: [{ name: "correctness" }, { name: "tests" }],
      reviewers: [
        { harness: "codex", model: astra, name: "correctness" },
        { harness: "codex", model: astra, name: "tests" },
      ],
      status: "passed",
    });
    const criteria = review.mock.calls.map(([model, prompt]) => [
      model,
      /Criteria:\n(.*)/u.exec(prompt)?.[1],
    ]);
    expect(criteria).toEqual([
      ["opus", "Trusted criteria"],
      ["opus", "Security criteria"],
      [astra, "Trusted criteria"],
      [astra, "Test criteria"],
    ]);
    expect(() => requireAiReview(codex)).not.toThrow();
  });

  it("refuses a review with no reviewer for the harness instead of passing", () => {
    const { input } = setup(undefined, ["first"], undefined, { codex: "gpt-6.3-astra" });
    const claude = { ...input, env: { CLAUDE_CODE_SESSION_ID: "session" } };
    const review = vi.fn(() => ({ findings: [] }));
    expect(() => runAiReview(claude, review)).toThrow("ai-review-no-reviewer");
    expect(() => requireAiReview(claude)).toThrow("ai-review-no-reviewer");
    expect(review).not.toHaveBeenCalled();
    const codex = { ...input, env: { CODEX_THREAD_ID: "thread" } };
    expect(runAiReview(codex, review)).toMatchObject({ status: "passed" });
    expect(() => requireAiReview(codex)).not.toThrow();
  });

  it("isolates partial retries and READY by harness even for identical model names", () => {
    const { input } = setup(undefined, undefined, undefined, { codex: "same", claude: "same" });
    const codex = { ...input, env: { CODEX_THREAD_ID: "child" } };
    const claude = { ...input, env: {}, leadHarness: () => "claude" as const };
    const review = vi.fn().mockReturnValueOnce({ findings: [] }).mockReturnValueOnce({});
    expect(runAiReview(codex, review)).toMatchObject({ status: "provider-failure" });
    const success = vi.fn(() => ({ findings: [] }));
    expect(runAiReview(claude, success)).toMatchObject({ status: "passed" });
    expect(success).toHaveBeenCalledTimes(2);
    expect(() => requireAiReview(codex)).toThrow("ai-review-provider-failure");
    expect(runAiReview(codex, success)).toMatchObject({ status: "passed" });
    expect(success).toHaveBeenCalledTimes(3);
  });

  it("runs Claude in safe mode without tools and accepts only successful structured reports", () => {
    const { input } = setup(undefined, ["first"], undefined, model);
    const env = { PATH: input.root, CLAUDE_CODE_SESSION_ID: "session", RESPONSE: "" };
    const candidate = { ...input, env };
    expect(runAiReview(candidate)).toMatchObject({
      reports: [{ error: "claude-unavailable", hint: "Install claude and put it on PATH." }],
    });
    writeFileSync(
      join(input.root, "claude"),
      [
        `#!${process.execPath}`,
        "const args = process.argv.slice(2);",
        'for (const flag of ["--print","--safe-mode","--strict-mcp-config","--no-session-persistence",',
        '"--tools","--json-schema"]) if (!args.includes(flag)) process.exit(1);',
        'if (args.includes("--bare") || args[args.indexOf("--tools")+1] !== "" ) process.exit(1);',
        'if (args[args.indexOf("--model")+1] !== "opus") process.exit(1);',
        'if (args[args.indexOf("--output-format")+1] !== "json") process.exit(1);',
        'if (!JSON.parse(args[args.indexOf("--json-schema")+1]).properties.findings) process.exit(1);',
        'if (!require("node:fs").readFileSync(0,"utf8").includes("+first")) process.exit(1);',
        "process.stdout.write(process.env.RESPONSE);",
      ].join("\n"),
      { mode: 0o700 },
    );
    const result = { type: "result", subtype: "success", is_error: false };
    env.RESPONSE = JSON.stringify({ ...result, result: '{"findings":[]}' });
    expect(runAiReview(candidate)).toMatchObject({ reports: [{ error: "invalid-report" }] });
    env.RESPONSE = JSON.stringify({
      ...result,
      is_error: true,
      structured_output: { findings: [] },
    });
    expect(runAiReview(candidate)).toMatchObject({ reports: [{ error: "claude-failed" }] });
    env.RESPONSE = JSON.stringify({ ...result, structured_output: { findings: [] } });
    expect(runAiReview(candidate)).toMatchObject({ status: "passed", round: 1 });
    expect(() => requireAiReview(candidate)).not.toThrow();
  });
});
