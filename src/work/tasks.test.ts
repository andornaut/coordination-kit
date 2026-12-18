import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { main } from "../cli.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../core/testFixtures.ts";
import { Store } from "../store/db.ts";
import { readyProjectTask } from "../store/projects/tasks.ts";
import { checkWork } from "../workfiles/check.ts";

const MAINTAINER = "00000000-0000-4000-8000-000000000001";
const OWNER = "00000000-0000-4000-8000-000000000002";
const TASK = "task-0001";
const PREREQUISITE = "task-0002";
const DEPENDENT = "task-0003";
const forge = vi.hoisted(() => ({
  create: vi.fn(),
  merge: vi.fn(),
  read: vi.fn(),
  readCi: vi.fn(),
}));
const forgeTarget = vi.hoisted(() => vi.fn());
vi.mock("../adapters/forge/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../adapters/forge/index.ts")>()),
  createForge: (target: unknown) => {
    forgeTarget(target);
    return forge;
  },
}));

async function exactLanding(mode: "ai" | "pr-squash" | "pr-merge"): Promise<void> {
  vi.resetAllMocks();
  const hasAi = mode !== "pr-squash";
  const scratch = mkdtempSync(join(tmpdir(), "ck-project-"));
  try {
    const repo = join(scratch, "product");
    const reviewerBin = join(scratch, "reviewer-bin");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const invoke = async (caller: string, ...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: repo,
          // Only PATH and HOME from the host, so its Coordination Kit root and session never apply.
          env: {
            CODEX_THREAD_ID: caller,
            HOME: scratch,
            PATH: `${reviewerBin}:${process.env.PATH ?? ""}`,
          },
          err: (text) => {
            err += text;
          },
          out: (text) => {
            out += text;
          },
        },
        args,
      );
      return { code, err, out };
    };
    const ok = async (caller: string, ...args: string[]) => {
      const result = await invoke(caller, ...args);
      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      return result.out;
    };
    const setup = async (...args: string[]) => ok(MAINTAINER, ...args);

    git("init", "-b", "main");
    git("init", "--bare", join(scratch, "remote"));
    git("config", "user.name", "Test Maintainer");
    git("config", "user.email", "maintainer@example.test");
    // The forge comes from the remote URL; fetches and pushes go to the local bare remote.
    const url = mode === "ai" ? join(scratch, "remote") : "https://github.com/example/product.git";
    git("remote", "add", "origin", url);
    if (mode !== "ai") {
      git("config", `url.${join(scratch, "remote")}.insteadOf`, url);
    }

    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    await setup("init", "--project", "product", "--role", "maintainer", "--role", "implementation");
    if (mode !== "ai") {
      const configFile = join(repo, "coordination-kit.json");
      const config = JSON.parse(readFileSync(configFile, "utf8"));
      config.review = [{ type: "pr", ...(mode === "pr-squash" ? { mergeMethod: "squash" } : {}) }];
      writeFileSync(configFile, JSON.stringify(config));
    }
    await setup("join", "product/maintainer");
    expect(JSON.parse(await ok(OWNER, "join", "product/implementation")).checkpoint).toBe(
      ".coordination-kit/handoffs/product/implementation/current.md",
    );

    git("add", ".gitignore", "coordination-kit.json");
    if (hasAi) {
      mkdirSync(reviewerBin);
      writeFileSync(
        join(reviewerBin, "codex"),
        [
          "#!/bin/sh",
          "set -eu",
          'while [ "$#" -gt 0 ]; do',
          '  case "$1" in',
          '    --model) test "$2" = fixture-model ;;',
          '    --output-last-message) report="$2" ;;',
          "  esac",
          "  shift",
          "done",
          'grep -F "Scope:" >/dev/null',
          "printf '%s\\n' '{\"findings\":[]}' > \"$report\"",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const configFile = join(repo, "coordination-kit.json");
      writeFileSync(join(repo, "review.md"), "Report reproducible correctness issues.\n");
      writeFileSync(
        configFile,
        JSON.stringify({
          ...JSON.parse(readFileSync(configFile, "utf8")),
          review: [
            {
              type: "ai",
              blockOnFail: true,
              runByDefault: true,
              reviewers: [
                {
                  model: { codex: "fixture-model", claude: "opus" },
                  name: "correctness",
                  skill: "review.md",
                },
              ],
              maxRounds: 2,
            },
            ...(mode === "ai" ? [] : [{ type: "pr" }]),
          ],
        }),
      );
      git("add", "coordination-kit.json", "review.md");
    }
    git("commit", "-m", "Set up product workflow");
    git("push", "-u", "origin", "main");
    await setup(
      "work",
      "propose",
      TASK,
      "--owner",
      "product/implementation",
      "--title",
      "Fix input",
      "--description",
      "Reject blank input.",
    );
    expect(await invoke(MAINTAINER, "work", "start", TASK)).toMatchObject({
      code: 3,
      err: '{"error":"not-owner"}\n',
    });
    const started = await ok(OWNER, "work", "start", TASK);
    expect(JSON.parse(started)).toMatchObject({
      task: { start: { actor: { nativeId: OWNER, role: "product/implementation" } } },
    });
    git("checkout", "-b", "task/input");
    mkdirSync(join(repo, "docs", "work"), { recursive: true });
    const workFile = join(repo, "docs", "work", `${TASK}.md`);
    const rendered = await setup("work", "file", TASK);
    if (mode === "ai") {
      // The item's worktree is created at the checkout root on its own branch.
      const result = await ok(OWNER, "work", "file", TASK, "--write");
      const linked = join(repo, ".worktrees", TASK);
      const written = join(linked, "docs", "work", `${TASK}.md`);
      expect(JSON.parse(result)).toMatchObject({
        app: "product",
        id: TASK,
        index: join(linked, "docs", "design", "implementation.md"),
        path: written,
      });
      expect(readFileSync(written, "utf8")).toBe(rendered);
      expect(
        execFileSync("git", ["branch", "--show-current"], { cwd: linked, encoding: "utf8" }),
      ).toBe(`${TASK}\n`);
      writeFileSync(written, `${rendered}Keep this note.\n`);
      expect(await invoke(OWNER, "work", "file", TASK, "--write")).toMatchObject({
        code: 3,
        err: '{"error":"work-file-exists"}\n',
      });
      expect(readFileSync(written, "utf8")).toBe(`${rendered}Keep this note.\n`);
    }
    const verification = "\n\n## Verification\n\n";
    expect(rendered).toContain(verification);
    expect(rendered.indexOf("## Outcome")).toBeGreaterThan(rendered.indexOf("## Verification"));
    const approved = rendered.slice(0, rendered.indexOf(verification));
    writeFileSync(workFile, `${approved}\n`);
    writeFileSync(join(repo, "input.txt"), "first\n");
    git("add", "docs/work", "input.txt");
    git("commit", "-m", "Fix input");

    const requestReady = (sha: string, task = TASK, branch = "task/input") =>
      invoke(
        OWNER,
        "work",
        "ready",
        task,
        "--branch",
        branch,
        "--head",
        sha,
        "--summary",
        "Input validated",
        "--evidence",
        "checks:focused",
      );
    const ready = async () => {
      const sha = git("rev-parse", "HEAD");
      if (hasAi) {
        expect(await requestReady(sha)).toMatchObject({
          code: 3,
          err: expect.stringContaining(
            `{"error":"ai-review-required","reason":"run coordination-kit work ai-review product:${TASK} --base `,
          ),
        });
        expect(JSON.parse(await ok(OWNER, "work", "ai-review", TASK, "--head", sha))).toMatchObject(
          { sha, status: "passed" },
        );
      }
      const result = await requestReady(sha);
      expect(result).toMatchObject({ code: 0, err: "" });
      const packet = JSON.parse(result.out);
      expect(packet).toMatchObject({
        changedPaths: [`docs/work/${TASK}.md`, "input.txt"],
        task: { state: "ready" },
      });
      return sha;
    };
    await ready();

    const verifiedFile = [
      `${approved}${verification}### Input checks`,
      "",
      "Reject blank input and preserve valid input.",
      "",
      "```text",
      "## Example response",
      "```",
      "",
      "## Outcome",
      "",
      "Both input checks passed.",
      "",
    ].join("\n");
    if (mode === "ai") {
      const rejectWorkFile = async (invalid: string, err: string) => {
        writeFileSync(workFile, invalid);
        git("add", workFile);
        git("commit", "-m", "Change the work file");
        expect(await requestReady(git("rev-parse", "HEAD"))).toMatchObject({ code: 3, err });
      };
      const invalid = (reason: string) =>
        `{"error":"project-work-file-invalid","reason":"${reason}"}\n`;
      const mismatch = '{"error":"project-work-file-mismatch"}\n';
      // The form before Coordination Kit 20.3 has no front matter.
      await rejectWorkFile(`# Fix input\n\nTask: ${TASK}\n`, invalid("front-matter-missing"));
      await rejectWorkFile(
        verifiedFile.replace(`id: ${TASK}`, "id: task-0009"),
        invalid("id-mismatch"),
      );
      await rejectWorkFile(
        verifiedFile.replace("design: implementation\n", ""),
        invalid("field-missing"),
      );
      await rejectWorkFile(
        verifiedFile.replace("owner: product/implementation", "owner: product/maintainer"),
        mismatch,
      );
      await rejectWorkFile(verifiedFile.replace("status: approved", "status: cancelled"), mismatch);
    }
    writeFileSync(workFile, verifiedFile);
    writeFileSync(join(repo, "input.txt"), "second\n");
    git("add", workFile, "input.txt");
    git("commit", "-m", "Cover another input case");
    const head = await ready();
    if (mode === "ai") {
      git("remote", "set-url", "--push", "origin", join(scratch, "missing-remote"));
      expect((await invoke(OWNER, "work", "sync")).err).toContain("work-push-unconfirmed");
      git("config", "--unset", "remote.origin.pushurl");
      expect((await invoke(OWNER, "work", "merge", TASK)).err).toContain(
        "run work sync to reconcile the first publication",
      );
      await setup("work", "sync");
      // With a remote that names GitHub, merge waits for the candidate's CI and needs it passed.
      const github = "https://github.com/example/product.git";
      git("remote", "set-url", "origin", github);
      git("config", `url.${join(scratch, "remote")}.insteadOf`, github);
      let ciState = "failed";
      forge.readCi.mockImplementation((sha: string) => ({
        runs: [{ name: "tests", state: ciState }],
        sha,
        state: ciState,
      }));
      expect(await invoke(OWNER, "work", "merge", TASK)).toMatchObject({
        code: 3,
        err: '{"error":"project-candidate-checks-failed","reason":"tests"}\n',
      });
      ciState = "pending";
      expect(await invoke(OWNER, "work", "merge", TASK, "--ci-timeout", "0")).toMatchObject({
        code: 1,
        err: "coordination-kit: project-candidate-checks-pending: tests\n",
      });
      expect(forge.readCi).toHaveBeenLastCalledWith(head, undefined);
      ciState = "passed";
      expect(JSON.parse(await ok(OWNER, "work", "merge", TASK))).toMatchObject({ submitted: true });
      // The merged work file on main leaves a proposal with a candidate a proposal.
      git("fetch", "-q", "origin");
      git("branch", "-f", "main", "origin/main");
      expect(JSON.parse(await ok(OWNER, "work", "show", TASK))).toMatchObject({
        kind: "proposed",
        task: { state: "ready" },
      });
      // The merge's passed CI is the landing evidence.
      expect(JSON.parse(await ok(OWNER, "work", "verify", TASK))).toMatchObject({
        task: { landingEvidence: `ci:${head}`, mergedSha: head, state: "landed" },
      });
      expect(forge.readCi).toHaveBeenLastCalledWith(head, "main");
    } else {
      git("push", "-u", "origin", "task/input");
      const policyFile = join(repo, "coordination-kit.json");
      const policy = readFileSync(policyFile, "utf8");
      const changed = JSON.parse(policy);
      const prStage = (changed.review as { type: string; mergeMethod?: string }[]).find(
        ({ type }) => type === "pr",
      )!;
      prStage.mergeMethod = "rebase";
      writeFileSync(policyFile, JSON.stringify(changed));
      const refusal = { code: 3, err: '{"error":"project-review-policy-changed"}\n' };
      expect(await invoke(OWNER, "work", "pr", TASK)).toMatchObject(refusal);
      expect(await invoke(OWNER, "work", "pr", TASK, "--number", "4")).toMatchObject(refusal);
      expect(forge.create).not.toHaveBeenCalled();
      expect(forge.read).not.toHaveBeenCalled();
      writeFileSync(policyFile, policy);

      const open = {
        base: "main",
        head: "task/input",
        headSha: head,
        mergeSha: null,
        number: 4,
        state: "open",
        url: "https://github.com/example/product/pull/4",
      };
      forge.create.mockResolvedValue(open);
      await ok(OWNER, "work", "pr", TASK);
      expect(forge.create).toHaveBeenCalledWith(expect.objectContaining({ headSha: head }));
      expect(forgeTarget).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider: "github", repository: "example/product" }),
      );

      // An unchanged head can return to review under a changed policy.
      forge.read.mockResolvedValue(open);
      writeFileSync(policyFile, JSON.stringify(changed));
      const refreshed = JSON.parse(
        await ok(
          OWNER,
          "work",
          "ready",
          TASK,
          "--branch",
          "task/input",
          "--head",
          head,
          "--summary",
          "Review again",
          "--evidence",
          "checks:refreshed",
          "--refresh-policy",
        ),
      );
      expect(refreshed.task).toMatchObject({
        candidateRevision: expect.any(String),
        reviewRequest: null,
      });
      await ok(OWNER, "work", "pr", TASK, "--number", "4");

      forge.read.mockResolvedValueOnce({ ...open, headSha: git("rev-parse", "origin/main") });
      expect(await invoke(OWNER, "work", "merge", TASK)).toMatchObject({
        code: 3,
        err: '{"error":"project-review-head-mismatch"}\n',
      });
      expect(forge.merge).not.toHaveBeenCalled();
      expect(JSON.parse(await ok(OWNER, "work", "merge", TASK))).toMatchObject({ submitted: true });
      expect(forge.merge).toHaveBeenCalledExactlyOnceWith({
        base: "main",
        headSha: head,
        number: 4,
      });

      // Simulate the provider merge and check the exact merge SHA.
      git("checkout", "main");
      if (mode === "pr-squash") {
        git("merge", "--squash", "task/input");
        git("commit", "-m", "Human squash merge");
      } else {
        git("merge", "--no-ff", "-m", "Human merge commit", "task/input");
        git("merge-base", "--is-ancestor", head, "HEAD");
      }
      git("push", "origin", "main");
      const merge = git("rev-parse", "HEAD");
      expect(merge).not.toBe(head);
      forge.read.mockResolvedValue({ ...open, mergeSha: merge, state: "merged" });
      let state = "pending";
      forge.readCi.mockImplementation((sha: string) => {
        const current = sha === merge ? state : "passed";
        return { runs: [{ name: "tests", state: current }], sha, state: current };
      });
      // CI still running at the end of the wait is a problem: the report prints and the command
      // exits 1, quietly.
      const pending = await invoke(OWNER, "work", "verify", TASK, "--ci-timeout", "0");
      expect(pending).toMatchObject({ code: 1, err: "" });
      expect(JSON.parse(pending.out)).toMatchObject({
        ci: { runs: [{ name: "tests", state: "pending" }], sha: merge, state: "pending" },
        task: { mergedSha: merge, state: "merged" },
      });
      expect(await invoke(OWNER, "work", "verify", TASK, "--ci-timeout", "soon")).toMatchObject({
        code: 2,
      });
      // A changed merge method keeps the merge target, so the original candidate still verifies.
      prStage.mergeMethod = "merge";
      writeFileSync(policyFile, JSON.stringify(changed));
      state = "passed";
      expect(JSON.parse(await ok(OWNER, "work", "verify", TASK))).toMatchObject({
        ci: { sha: merge, state: "passed" },
        task: { landingEvidence: `ci:${merge}`, mergedSha: merge, state: "landed" },
      });
      expect(forge.readCi).toHaveBeenLastCalledWith(merge, "main");
      expect(forgeTarget).toHaveBeenLastCalledWith(
        expect.objectContaining({ mergeMethod: "merge", provider: "github" }),
      );
    }
    expect(JSON.parse(await setup("work", "list"))).toMatchObject({
      items: [
        {
          app: "product",
          id: TASK,
          kind: "proposed",
          milestone: "landed",
          owner: "product/implementation",
        },
      ],
    });
    if (mode === "ai") {
      await setup("work", "compact");
      await setup("work", "sync");
      const propose = ["work", "propose"] as const;
      const scope = [
        "--owner",
        "product/implementation",
        "--description",
        "Declared scope",
      ] as const;
      await setup(...propose, PREREQUISITE, ...scope, "--title", "Old prerequisite");
      expect(
        await invoke(MAINTAINER, ...propose, "other", ...scope, "--title", "Unnumbered"),
      ).toMatchObject({ code: 3, err: '{"error":"invalid-work-id"}\n' });
      expect(
        await invoke(
          MAINTAINER,
          ...propose,
          DEPENDENT,
          ...scope,
          "--title",
          "Dependent work",
          "--depends-on",
          "Not A Ref",
        ),
      ).toMatchObject({ code: 3, err: '{"error":"invalid-project-task-dependency"}\n' });
      // A bare dependency resolves in the sole app, like `product:ID`.
      await setup(
        ...propose,
        DEPENDENT,
        ...scope,
        "--title",
        "Dependent work",
        "--depends-on",
        PREREQUISITE,
      );
      await setup(
        ...propose,
        DEPENDENT,
        ...scope,
        "--title",
        "Dependent work",
        "--depends-on",
        `product:${PREREQUISITE}`,
      );
      expect(
        JSON.parse(await ok(OWNER, "work", "cancel", PREREQUISITE, "--reason", "Superseded scope")),
      ).toMatchObject({ task: { state: "declined" } });
      expect(await invoke(OWNER, "work", "start", DEPENDENT)).toMatchObject({ code: 3 });
      const replace = [
        "work",
        "replace-dependency",
        DEPENDENT,
        "--dependency",
        `product:${PREREQUISITE}`,
        "--replacement",
        `product:${TASK}`,
      ];
      expect(JSON.parse(await ok(OWNER, ...replace))).toMatchObject({ duplicate: false });
      expect(JSON.parse(await ok(OWNER, ...replace))).toMatchObject({ duplicate: true });
      expect(JSON.parse(await ok(OWNER, "work", "start", DEPENDENT))).toMatchObject({
        task: { dependsOn: [TASK], state: "in-progress" },
      });
      git("checkout", "-b", "task/dependent", "refs/remotes/origin/main");
      const dependentFile = join(repo, "docs", "work", `${DEPENDENT}.md`);
      const dependent = await setup("work", "file", DEPENDENT);
      expect(dependent).toContain(
        [
          "## References",
          "",
          "- Design: [implementation](../design/implementation.md)",
          `- Depends on: [${TASK}](${TASK}.md)${verification}`,
        ].join("\n"),
      );
      writeFileSync(dependentFile, dependent);
      git("add", dependentFile);
      git("commit", "-m", "Write the dependent work file");
      const prepareDependent = async () => {
        const sha = git("rev-parse", "HEAD");
        await ok(OWNER, "work", "ai-review", DEPENDENT, "--head", sha);
        return requestReady(sha, DEPENDENT, "task/dependent");
      };
      expect(await prepareDependent()).toMatchObject({ code: 0, err: "" });
      const next = dependent
        .replace("<!-- Describe the checks and expected results. -->", "Run the focused checks.")
        .replace(
          "<!-- Record exact-revision results and evidence when available. -->",
          "Focused checks passed. Evidence was recorded in the task.",
        );
      writeFileSync(dependentFile, next);
      git("add", dependentFile);
      git("commit", "-m", "Fill in verification");
      expect(await prepareDependent()).toMatchObject({ code: 0, err: "" });
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

it.each(["ai", "pr-squash", "pr-merge"] as const)(
  "runs standalone %s review through exact landing",
  exactLanding,
  15_000,
);

it("defaults the owner and refuses a linked root", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ck-proposed-"));
  try {
    const repo = join(scratch, "sample");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    const run = async (cwd: string, ...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd,
          env: { PATH: process.env.PATH },
          err: (text) => {
            err += text;
          },
          out: (text) => {
            out += text;
          },
        },
        args,
      );
      return { code, err, json: out === "" ? null : (JSON.parse(out) as unknown) };
    };
    const scope = ["--title", "Review", "--description", "Check."];
    // The first role is the app's default role.
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect(
      await run(repo, "init", "--project", "sample", "--role", "reviewer", "--role", "maintainer"),
    ).toMatchObject({ code: 0 });
    expect(
      await run(repo, "work", "propose", "sample-0001", "--owner", "sample", ...scope),
    ).toMatchObject({ code: 3, err: '{"error":"project-owner-unconfigured"}\n' });
    // The owner is an address of the item's app, never a bare role name.
    expect(
      await run(repo, "work", "propose", "sample-0001", "--owner", "reviewer", ...scope),
    ).toMatchObject({ code: 3, err: '{"error":"project-owner-unconfigured"}\n' });
    expect(
      await run(repo, "work", "propose", "sample-0001", "--owner", "sample/Reviewer", ...scope),
    ).toMatchObject({ code: 2, err: expect.stringContaining("contains an uppercase letter") });
    expect(await run(repo, "work", "propose", "sample-0001", ...scope)).toMatchObject({
      code: 0,
      json: {
        task: {
          app: "sample",
          owner: "sample/reviewer",
          proposal: { actor: { nativeId: null, role: "coordination-kit/operator" } },
        },
      },
    });
    expect(await run(repo, "work", "start", "sample-0009")).toMatchObject({
      code: 3,
      err: '{"error":"work-file-missing"}\n',
    });

    git("add", "coordination-kit.json", ".gitignore");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
    const linked = join(scratch, "linked");
    git("worktree", "add", "-q", "--detach", linked, "HEAD");
    expect(await run(linked, "work", "list")).toEqual({
      code: 3,
      err: '{"error":"project-primary-root-required","reason":"use --root with the primary checkout"}\n',
      json: null,
    });
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
    expect(await run(linked, "work", "list", "--root", repo)).toMatchObject({
      code: 0,
      json: { items: [{ id: "sample-0001", kind: "proposed", milestone: "proposed" }] },
    });
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});

it("fences a proposed item's start like a work-file item and closes it for its owner or the operator", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ck-proposed-"));
  try {
    const repo = join(scratch, "sample");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const runAs = async (session: NodeJS.ProcessEnv, ...args: string[]) => {
      let err = "";
      const code = await main(
        {
          cwd: repo,
          env: { PATH: process.env.PATH, ...session },
          err: (text) => {
            err += text;
          },
          out: () => undefined,
        },
        args,
      );
      return { code, err };
    };
    const owner = { CODEX_THREAD_ID: OWNER };
    const other = { CODEX_THREAD_ID: MAINTAINER };
    const refused = (error: string) => ({ code: 3, err: `{"error":"${error}"}\n` });
    const ok = { code: 0, err: "" };
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect(
      await runAs({}, "init", "--project", "sample", "--role", "maintainer", "--role", "reviewer"),
    ).toMatchObject(ok);
    for (const [id, ...extra] of [
      ["sample-0001"],
      ["sample-0002", "--depends-on", "sample-0001"],
      ["sample-0003"],
      ["sample-0004"],
    ] as [string, ...string[]][]) {
      // eslint-disable-next-line no-await-in-loop
      const proposed = await runAs(
        {},
        ...["work", "propose", id, "--owner", "sample/reviewer"],
        ...["--title", "Review", "--description", "Check.", ...extra],
      );
      expect(proposed).toMatchObject(ok);
    }
    expect(await runAs(owner, "join", "sample/reviewer")).toMatchObject(ok);
    expect(await runAs(other, "join", "sample/maintainer")).toMatchObject(ok);
    const replace = ["--dependency", "sample-0001", "--replacement", "sample-0004"];

    // Another role neither cancels nor rewires the owner's item.
    expect(await runAs(other, "work", "cancel", "sample-0001", "--reason", "No")).toMatchObject(
      refused("not-owner"),
    );
    expect(
      await runAs(other, "work", "replace-dependency", "sample-0002", ...replace),
    ).toMatchObject(refused("not-owner"));

    // A work, role or app hold refuses the start for the owner and the operator alike.
    for (const [index, target] of ["sample:sample-0003", "sample/reviewer", "sample"].entries()) {
      const hold = `h-test-${index}`;
      // eslint-disable-next-line no-await-in-loop
      expect(await runAs({}, "hold", "set", hold, target, "--reason", "Wait")).toMatchObject(ok);
      for (const caller of [owner, {}]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await runAs(caller, "work", "start", "sample-0003")).toMatchObject(
          refused("work-held"),
        );
      }
      // eslint-disable-next-line no-await-in-loop
      expect(await runAs({}, "hold", "release", hold)).toMatchObject(ok);
    }

    // A pending question fences the start until it closes.
    expect(
      await runAs(
        owner,
        ...["question", "open", "q-fence", "--title", "Proceed", "--option", "Yes"],
        ...["--option", "No", "--depends-on", "sample-0003"],
      ),
    ).toMatchObject(ok);
    expect(await runAs(owner, "work", "start", "sample-0003")).toMatchObject(
      refused("work-question-pending"),
    );
    expect(await runAs(owner, "question", "cancel", "q-fence", "--reason", "Moot")).toMatchObject(
      ok,
    );

    // The owner's role hold refuses its own transitions, but not the operator's cleanup.
    expect(
      await runAs({}, "hold", "set", "h-test-role", "sample/reviewer", "--reason", "Wait"),
    ).toMatchObject(ok);
    expect(await runAs(owner, "work", "cancel", "sample-0004", "--reason", "No")).toMatchObject(
      refused("project-role-held"),
    );
    expect(await runAs({}, "work", "cancel", "sample-0001", "--reason", "Dropped")).toMatchObject(
      ok,
    );
    expect(await runAs({}, "work", "replace-dependency", "sample-0002", ...replace)).toMatchObject(
      ok,
    );
    expect(await runAs({}, "hold", "release", "h-test-role")).toMatchObject(ok);
    expect(await runAs(owner, "work", "start", "sample-0003")).toMatchObject(ok);

    // The question fence also holds a started item at ready and verify.
    expect(
      await runAs(
        owner,
        ...["question", "open", "q-ready", "--title", "Ship", "--option", "Yes"],
        ...["--option", "No", "--depends-on", "sample-0003"],
      ),
    ).toMatchObject(ok);
    const candidate = ["--branch", "task/review", "--head", "a".repeat(40)];
    expect(
      await runAs(
        owner,
        ...["work", "ready", "sample-0003", ...candidate],
        ...["--summary", "Done", "--evidence", "Checked"],
      ),
    ).toMatchObject(refused("work-question-pending"));
    expect(await runAs(owner, "work", "verify", "sample-0003")).toMatchObject(
      refused("work-question-pending"),
    );
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});

it("hands a proposal to its work file once the file is on main", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ck-filed-"));
  try {
    const repo = join(scratch, "sample");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
        cwd: repo,
        encoding: "utf8",
      }).trim();
    const run = async (...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: repo,
          env: { PATH: process.env.PATH },
          err: (text) => {
            err += text;
          },
          out: (text) => {
            out += text;
          },
        },
        args,
      );
      return { code, err, json: out === "" ? null : (JSON.parse(out) as Record<string, unknown>) };
    };
    const ok = { code: 0, err: "" };
    const refused = (error: string) => ({ code: 3, err: `{"error":"${error}"}\n` });
    const fileOnMain = (id: string, status = "approved") => {
      const path = join(repo, "docs", "work", `${id}.md`);
      mkdirSync(join(repo, "docs", "work"), { recursive: true });
      writeFileSync(
        path,
        [
          "---",
          `id: ${id}`,
          "title: Review",
          `status: ${status}`,
          "approved: user, 2026-11-01",
          "design: coordination",
          "owner: sample/reviewer",
          "---",
          "",
          "## Scope",
          "",
          "Check.",
          "",
        ].join("\n"),
      );
      git("add", "-A");
      git("commit", "-qm", `Add ${id}`);
      return git("rev-parse", "HEAD");
    };
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect(
      await run("init", "--project", "sample", "--role", "maintainer", "--role", "reviewer"),
    ).toMatchObject(ok);
    git("add", "coordination-kit.json", ".gitignore");
    git("commit", "-qm", "init");
    for (const [id, ...extra] of [
      ["sample-0001"],
      ["sample-0002", "--depends-on", "sample-0001"],
      ["sample-0003"],
    ] as [string, ...string[]][]) {
      // eslint-disable-next-line no-await-in-loop
      const proposed = await run(
        ...["work", "propose", id, "--owner", "sample/reviewer"],
        ...["--title", "Review", "--description", "Check.", ...extra],
      );
      expect(proposed).toMatchObject(ok);
    }
    for (const id of ["sample-0001", "sample-0003"]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run("work", "start", id)).toMatchObject(ok);
    }
    const sha = git("rev-parse", "HEAD");

    // Without a work file on main the proposal keeps its verbs.
    expect(await run("work", "commit", "sample-0001", sha)).toMatchObject(
      refused("work-verb-unsupported"),
    );
    expect(await run("work", "show", "sample-0001")).toMatchObject({
      json: { kind: "proposed", task: { state: "in-progress" } },
    });

    // A hand-written work file merged on main is authoritative from then on.
    const merged = fileOnMain("sample-0001");
    expect(await run("work", "show", "sample-0001")).toMatchObject({
      json: {
        kind: "file",
        owner: "sample/reviewer",
        proposal: { state: "in-progress" },
        record: null,
        workFile: { path: "docs/work/sample-0001.md", status: "approved" },
      },
    });
    const listed = await run("work", "list");
    expect(
      (listed.json?.items as { id: string; kind: string }[]).filter(
        ({ id }) => id === "sample-0001",
      ),
    ).toEqual([expect.objectContaining({ kind: "file" })]);
    for (const args of [["merge"], ["pr"], ["file", "--write"]]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run("work", args[0]!, "sample-0001", ...args.slice(1));
      expect(result.code).toBe(3);
      expect(result.err).toMatch(
        args[0] === "file" ? /"work-file-exists"/ : /"work-file-authoritative"/,
      );
    }
    expect(await run("work", "start", "sample-0002")).toMatchObject(
      refused("project-task-dependency-unlanded"),
    );
    expect(await run("work", "commit", "sample-0001", merged, "--stage", "merged")).toMatchObject(
      ok,
    );
    expect(await run("work", "verify", "sample-0001")).toMatchObject({
      ...ok,
      json: { record: { finishedStatus: "done" } },
    });
    // The finished work file satisfies a proposal that depends on it.
    expect(await run("work", "start", "sample-0002")).toMatchObject(ok);

    // A cancelled proposal without a work file keeps its kind; once its work file is on main, the
    // file's own status decides.
    expect(await run("work", "cancel", "sample-0003", "--reason", "Dropped")).toMatchObject(ok);
    expect(await run("work", "commit", "sample-0003", sha)).toMatchObject(
      refused("work-verb-unsupported"),
    );
    const done = fileOnMain("sample-0003", "done");
    expect(await run("work", "show", "sample-0003")).toMatchObject({
      json: { kind: "file", proposal: { state: "cancelled" }, workFile: { status: "done" } },
    });
    expect(await run("work", "commit", "sample-0003", done, "--stage", "merged")).toMatchObject(ok);
    expect(await run("work", "verify", "sample-0003")).toMatchObject({
      ...ok,
      json: { record: { finishedStatus: "done" } },
    });

    // An ID with a work file on main is not proposed again.
    expect(
      await run(
        ...["work", "propose", "sample-0003", "--owner", "sample/reviewer"],
        ...["--title", "Review", "--description", "Check."],
      ),
    ).toMatchObject({
      code: 3,
      err: '{"error":"work-file-exists","reason":"the item has a work file on main"}\n',
    });

    // The proposal records replay unchanged.
    const before = (await run("work", "show", "sample-0001")).json;
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(repo));
    try {
      store.rebuild();
    } finally {
      store.close();
    }
    expect((await run("work", "show", "sample-0001")).json).toEqual(before);
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});

it("carries a proposal's standard work file from file --write through landing", async () => {
  vi.resetAllMocks();
  const scratch = mkdtempSync(join(tmpdir(), "ck-standard-"));
  try {
    const repo = join(scratch, "product");
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    const invoke = async (...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: repo,
          env: { CODEX_THREAD_ID: OWNER, PATH: process.env.PATH },
          err: (text) => {
            err += text;
          },
          out: (text) => {
            out += text;
          },
        },
        args,
      );
      return { code, err, out };
    };
    const ok = async (...args: string[]) => {
      const result = await invoke(...args);
      expect(result).toMatchObject({ code: 0, err: "" });
      return result.out;
    };
    git(repo, "init", "-q", "-b", "main");
    git(repo, "init", "-q", "--bare", join(scratch, "remote"));
    git(repo, "remote", "add", "origin", join(scratch, "remote"));
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    await ok("init", "--project", "product");
    await ok("join", "product");
    git(repo, "add", ".gitignore", "coordination-kit.json");
    git(repo, "commit", "-qm", "Set up product");
    git(repo, "push", "-q", "-u", "origin", "main");
    const describe = ["--title", "Fix input", "--description", "Reject blank input."];
    await ok("work", "propose", TASK, ...describe);
    const started = JSON.parse(await ok("work", "start", TASK)) as {
      task: { start: { at: string } };
    };

    // The printed file is the standard form, approved on the day of the recorded start.
    const rendered = await ok("work", "file", TASK);
    const date = started.task.start.at.slice(0, 10);
    expect(rendered).toBe(
      [
        "---",
        `id: ${TASK}`,
        "title: Fix input",
        "status: approved",
        `approved: product, ${date}`,
        "design: product",
        "---",
        "",
        "## Scope",
        "",
        "Reject blank input.",
        "",
        "## Decisions",
        "",
        "None yet.",
        "",
        "## References",
        "",
        "- Design: [product](../design/product.md)",
        "",
        "## Verification",
        "",
        "<!-- Describe the checks and expected results. -->",
        "",
        "## Outcome",
        "",
        "<!-- Record exact-revision results and evidence when available. -->",
        "",
      ].join("\n"),
    );
    expect(await invoke("work", "file", TASK, "--design", "../up")).toMatchObject({
      code: 3,
      err: '{"error":"invalid-design-area"}\n',
    });
    const written = JSON.parse(await ok("work", "file", TASK, "--write"));
    const linked = join(repo, ".worktrees", TASK);
    expect(written).toMatchObject({
      index: join(linked, "docs", "design", "product.md"),
      path: join(linked, "docs", "work", `${TASK}.md`),
    });
    expect(readFileSync(written.path, "utf8")).toBe(rendered);
    expect(readFileSync(written.index, "utf8")).toBe(
      [
        "# Product",
        "",
        "## Work items",
        "",
        "| ID | Title | Link |",
        "| --- | --- | --- |",
        `| ${TASK} | Fix input | [${TASK}.md](../work/${TASK}.md) |`,
        "",
      ].join("\n"),
    );
    // The file and its index row pass check as written.
    expect(checkWork("test-host", linked)).toMatchObject({ findings: [], ok: true });

    writeFileSync(join(linked, "input.txt"), "fixed\n");
    git(linked, "add", "-A");
    git(linked, "commit", "-qm", "Fix input");
    const head = git(linked, "rev-parse", "HEAD");
    const branch = ["--branch", TASK];
    const text = ["--summary", "Input validated", "--evidence", "checks:focused"];
    expect(
      JSON.parse(await ok("work", "ready", TASK, ...branch, "--head", head, ...text)),
    ).toMatchObject({
      changedPaths: ["docs/design/product.md", `docs/work/${TASK}.md`, "input.txt"],
      task: { state: "ready" },
    });
    await ok("work", "merge", TASK);
    // The work file reaches main before verify; the proposal keeps its kind and closes.
    git(repo, "fetch", "-q", "origin");
    git(repo, "merge", "-q", "--ff-only", "origin/main");
    expect(JSON.parse(await ok("work", "show", TASK))).toMatchObject({
      kind: "proposed",
      task: { state: "ready" },
    });
    expect(JSON.parse(await ok("work", "verify", TASK))).toMatchObject({
      task: { mergedSha: head, state: "landed" },
    });
    expect(JSON.parse(await ok("work", "list"))).toMatchObject({
      items: [{ id: TASK, kind: "proposed", milestone: "landed" }],
    });
    // The remote's HEAD ref names the default branch `check` expects.
    git(repo, "remote", "set-head", "origin", "main");
    expect(JSON.parse(await ok("check"))).toMatchObject({ ok: true });

    // An answered question writes its decision into the landed file's Decisions section.
    await ok("question", "open", "q-blank", "--title", "Blank input?", "--work", `product:${TASK}`);
    expect(
      JSON.parse(await ok("question", "answer", "q-blank", "--text", "Reject it.")),
    ).toMatchObject({ decision: { id: `${TASK}/D1` } });
    expect(readFileSync(join(repo, "docs", "work", `${TASK}.md`), "utf8")).toMatch(
      /## Decisions\n\n- D1 \(.*answers q-blank\): Reject it\.\n\n## References/u,
    );

    git(repo, "commit", "-qam", "Record the decision");

    // A hand-written work file in the standard form is ready as it stands.
    await ok("work", "propose", PREREQUISITE, ...describe);
    await ok("work", "start", PREREQUISITE);
    git(repo, "checkout", "-q", "-b", "task/written", "origin/main");
    writeFileSync(
      join(repo, "docs", "work", `${PREREQUISITE}.md`),
      [
        "---",
        `id: ${PREREQUISITE}`,
        "title: Qualify the input checks",
        "status: approved",
        "approved: user, 2026-12-17",
        "design: product",
        "---",
        "",
        "## Scope",
        "",
        "Qualify every input check and admit those that pass.",
        "",
        "## Decisions",
        "",
        "- D1 (user, 2026-12-17; answers q-checks): Admit every passing check.",
        "",
        "## Verification",
        "",
        "The focused input checks pass.",
        "",
        "## Outcome",
        "",
      ].join("\n"),
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "Qualify the input checks");
    const written2 = git(repo, "rev-parse", "HEAD");
    expect(
      JSON.parse(
        await ok(
          ...["work", "ready", PREREQUISITE, "--branch", "task/written", "--head", written2],
          ...text,
        ),
      ),
    ).toMatchObject({ task: { state: "ready" } });
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});

it("merges a historical chat candidate under the current review policy after a policy refresh", async () => {
  vi.resetAllMocks();
  const scratch = mkdtempSync(join(tmpdir(), "ck-chat-"));
  try {
    const repo = join(scratch, "product");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const invoke = async (...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: repo,
          env: { CODEX_THREAD_ID: MAINTAINER, PATH: process.env.PATH },
          err: (text) => {
            err += text;
          },
          out: (text) => {
            out += text;
          },
        },
        args,
      );
      return { code, err, out };
    };
    const ok = async (...args: string[]) => {
      const result = await invoke(...args);
      expect(result).toMatchObject({ code: 0, err: "" });
      return JSON.parse(result.out);
    };
    git("init", "-q", "-b", "main");
    git("init", "-q", "--bare", join(scratch, "remote"));
    git("config", "user.name", "Test Maintainer");
    git("config", "user.email", "maintainer@example.test");
    git("remote", "add", "origin", join(scratch, "remote"));
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    await ok("init", "--project", "product");
    await ok("join", "product");
    git("add", ".gitignore", "coordination-kit.json");
    git("commit", "-qm", "Set up product");
    git("push", "-q", "-u", "origin", "main");
    await ok(
      "work",
      "propose",
      TASK,
      "--owner",
      "product",
      "--title",
      "Fix input",
      "--description",
      "Reject blank input.",
    );
    await ok("work", "start", TASK);
    git("checkout", "-q", "-b", "task/input");
    mkdirSync(join(repo, "docs", "work"), { recursive: true });
    const rendered = (await invoke("work", "file", TASK)).out;
    writeFileSync(
      join(repo, "docs", "work", `${TASK}.md`),
      `${rendered.slice(0, rendered.indexOf("\n\n## Verification\n\n"))}\n`,
    );
    writeFileSync(join(repo, "input.txt"), "fixed\n");
    git("add", "docs/work", "input.txt");
    git("commit", "-qm", "Fix input");
    const head = git("rev-parse", "HEAD");
    // A candidate readied under the removed chat review, which needed an approval.
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(repo));
    try {
      readyProjectTask(store, { nativeId: MAINTAINER, role: "product" }, TASK, {
        baseSha: git("rev-parse", "origin/main"),
        branch: "task/input",
        evidence: "checks:focused",
        headSha: head,
        policySha: "e".repeat(64),
        review: "chat",
        summary: "Input validated",
        // The target digest the candidate recorded: remote, branch and no forge.
        targetPolicySha: createHash("sha256")
          .update(JSON.stringify(["origin", "main", null, null, null]))
          .digest("hex"),
      });
    } finally {
      store.close();
    }
    expect(await invoke("work", "merge", TASK)).toMatchObject({
      code: 3,
      err: '{"error":"project-review-policy-changed"}\n',
    });
    const ready = ["work", "ready", TASK, "--branch", "task/input", "--head", head];
    const text = ["--summary", "Input validated", "--evidence", "checks:focused"];
    expect(await ok(...ready, ...text, "--refresh-policy")).toMatchObject({
      task: { candidate: { headSha: head, review: "off" }, state: "ready" },
    });
    expect(await ok("work", "merge", TASK)).toMatchObject({ submitted: true });
    expect(git("rev-parse", "origin/main")).toBe(head);
    expect(await ok("work", "verify", TASK)).toMatchObject({
      task: { mergedSha: head, state: "landed" },
    });
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
