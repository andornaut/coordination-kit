import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { main } from "../../cli.ts";

const MAINTAINER = "00000000-0000-4000-8000-000000000001";
const OWNER = "00000000-0000-4000-8000-000000000002";
const TASK = "task-0001";
const forge = vi.hoisted(() => ({
  create: vi.fn(),
  merge: vi.fn(),
  read: vi.fn(),
  verifyCi: vi.fn(),
}));
const forgeTarget = vi.hoisted(() => vi.fn());
vi.mock("../../adapters/forge/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../adapters/forge/index.ts")>()),
  createForge: (target: unknown) => {
    forgeTarget(target);
    return forge;
  },
}));

async function exactLanding(mode: "chat" | "pr-squash" | "pr-merge"): Promise<void> {
  const review = mode === "chat" ? "chat" : "pr";
  vi.resetAllMocks();
  const scratch = mkdtempSync(join(tmpdir(), "ck-project-"));
  try {
    const repo = join(scratch, "product");
    const reviewerBin = join(scratch, "reviewer-bin");
    mkdirSync(repo);
    let callerVariable = "CODEX_THREAD_ID";
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    const invoke = async (caller: string, ...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: repo,
          env: {
            ...process.env,
            [callerVariable]: caller,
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
    git("remote", "add", "origin", join(scratch, "remote"));

    await setup(
      "init",
      "--project",
      "product",
      "--role",
      "maintainer",
      "--role",
      "implementation",
      "--review",
      review,
    );
    if (review === "pr") {
      const configFile = join(repo, "coordination-kit.json");
      const config = JSON.parse(readFileSync(configFile, "utf8"));
      config.integration = {
        provider: "github",
        repository: "example/product",
        requiredChecks: ["tests"],
      };
      writeFileSync(configFile, JSON.stringify(config));
    }
    await setup(
      "project",
      "register",
      "--role",
      "maintainer",
      "--harness",
      "codex",
      "--native-id",
      MAINTAINER,
      "--native-project-id",
      "product",
    );
    await setup(
      "project",
      "register",
      "--role",
      "implementation",
      "--harness",
      "codex",
      "--native-id",
      OWNER,
    );
    expect(JSON.parse(await ok(OWNER, "session", "start")).checkpoint).toBe(
      ".coordination-kit/handoffs/implementation/current.md",
    );

    git("add", ".gitignore", "coordination-kit.json");
    if (mode === "chat") {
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
          'grep -F "Approved scope:" >/dev/null',
          "printf '%s\\n' '{\"findings\":[]}' > \"$report\"",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      writeFileSync(join(repo, "review.md"), "Report reproducible correctness issues.\n");
      writeFileSync(
        join(repo, "coordination-kit-review.json"),
        JSON.stringify({
          reviewers: [
            {
              model: { codex: "fixture-model", claude: "opus" },
              name: "correctness",
              skill: "review.md",
            },
          ],
          rounds: 2,
        }),
      );
      git("add", "coordination-kit-review.json", "review.md");
    }
    git("commit", "-m", "Set up product workflow");
    git("push", "-u", "origin", "main");
    await setup(
      "task",
      "propose",
      TASK,
      "--owner",
      "implementation",
      "--title",
      "Fix input",
      "--scope",
      "Reject blank input.",
    );
    const approval = await ok(OWNER, "task", "approve", TASK, "--approval", "chat:build");
    expect(JSON.parse(approval)).toMatchObject({
      task: { approval: { actor: { nativeId: OWNER, role: "implementation" } } },
    });
    await ok(OWNER, "task", "start", TASK);
    git("checkout", "-b", "task/input");
    mkdirSync(join(repo, "docs", "work"), { recursive: true });
    const workFile = join(repo, "docs", "work", `${TASK}.md`);
    const rendered = await setup("task", "work-file", TASK);
    if (mode === "chat") {
      const linked = join(scratch, "linked");
      git("worktree", "add", "--detach", linked);
      const result = await ok(
        OWNER,
        "task",
        "work-file",
        TASK,
        "--write",
        "--worktree",
        "../linked",
      );
      const written = join(linked, "docs", "work", `${TASK}.md`);
      expect(JSON.parse(result)).toMatchObject({ id: TASK, path: written });
      expect(readFileSync(written, "utf8")).toBe(rendered);
      writeFileSync(written, `${rendered}Keep this note.\n`);
      expect(
        await invoke(OWNER, "task", "work-file", TASK, "--write", "--worktree", "../linked"),
      ).toMatchObject({ code: 1 });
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
        "task",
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
      if (mode === "chat") {
        expect(await requestReady(sha)).toMatchObject({
          code: 1,
          err: expect.stringContaining(
            `ai-review-required: run coordination-kit task review ${TASK} --base `,
          ),
        });
        callerVariable = "CLAUDE_CODE_SESSION_ID";
        try {
          expect(
            JSON.parse(
              await ok(OWNER, "task", "review", TASK, "--head", sha, "--native-id", OWNER),
            ),
          ).toMatchObject({ sha, status: "passed" });
        } finally {
          callerVariable = "CODEX_THREAD_ID";
        }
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
    const first = await ready();
    expect(await invoke(OWNER, "task", "merge", TASK)).toMatchObject({
      code: 1,
      err: "coordination-kit: project-review-approval-required\n",
    });
    await setup("task", "approve-review", TASK, "--head", first, "--approval", "chat:first-review");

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
    if (mode === "chat") {
      const rejectWorkFile = async (invalid: string) => {
        writeFileSync(workFile, invalid);
        git("add", workFile);
        git("commit", "-m", "Change approved task record");
        expect(await requestReady(git("rev-parse", "HEAD"))).toMatchObject({
          code: 1,
          err: "coordination-kit: project-work-file-mismatch\n",
        });
      };
      await rejectWorkFile(verifiedFile.replace("Reject blank input.", "Accept blank input."));
      await rejectWorkFile(verifiedFile.replace("## Outcome", "## Notes"));
      await rejectWorkFile(`${verifiedFile}\n## Approved scope\nAccept blank input.\n`);
      await rejectWorkFile(
        `${verifiedFile}\nApproved scope\n--------------\nAccept blank input.\n`,
      );
    }
    writeFileSync(workFile, verifiedFile);
    writeFileSync(join(repo, "input.txt"), "second\n");
    git("add", workFile, "input.txt");
    git("commit", "-m", "Cover another input case");
    const head = await ready();
    expect(await invoke(OWNER, "task", "merge", TASK)).toMatchObject({
      code: 1,
      err: "coordination-kit: project-review-approval-required\n",
    });
    if (review === "chat") {
      await setup("work", "migrate");
      git("remote", "set-url", "--push", "origin", join(scratch, "missing-remote"));
      expect((await invoke(OWNER, "work", "sync")).err).toContain("work-push-unconfirmed");
      git("config", "--unset", "remote.origin.pushurl");
      await setup(
        "task",
        "approve-review",
        TASK,
        "--head",
        head,
        "--approval",
        "chat:exact-review",
      );
      expect((await invoke(OWNER, "task", "merge", TASK)).err).toContain(
        "run work sync to reconcile the first publication",
      );
      await setup("work", "sync");
      expect(JSON.parse(await ok(OWNER, "task", "merge", TASK))).toMatchObject({ submitted: true });
      expect(JSON.parse(await ok(OWNER, "task", "verify", TASK))).toMatchObject({
        task: { mergedSha: head, state: "merged" },
      });
      expect(
        JSON.parse(await ok(OWNER, "task", "verify", TASK, "--evidence", "checks:landed")),
      ).toMatchObject({
        task: { mergedSha: head, state: "landed" },
      });
    } else {
      git("push", "-u", "origin", "task/input");
      const policyFile = join(repo, "coordination-kit.json");
      const policy = readFileSync(policyFile, "utf8");
      const changed = JSON.parse(policy);
      changed.integration.requiredChecks = ["different-check"];
      writeFileSync(policyFile, JSON.stringify(changed));
      const refusal = { code: 1, err: "coordination-kit: project-review-policy-changed\n" };
      expect(await invoke(OWNER, "task", "open-review", TASK)).toMatchObject(refusal);
      expect(await invoke(OWNER, "task", "link-review", TASK, "--number", "4")).toMatchObject(
        refusal,
      );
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
      await ok(OWNER, "task", "open-review", TASK);
      expect(forge.create).toHaveBeenCalledWith(expect.objectContaining({ headSha: head }));

      // An unchanged head can return to review under a changed policy, with a new approval.
      forge.read.mockResolvedValue(open);
      writeFileSync(policyFile, JSON.stringify(changed));
      const refreshed = JSON.parse(
        await ok(
          OWNER,
          "task",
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
        requiresRevisionApproval: true,
        reviewRequest: null,
      });
      const approve = [
        "task",
        "approve-review",
        TASK,
        "--head",
        head,
        "--approval",
        "chat:refresh",
      ];
      expect(await invoke(MAINTAINER, ...approve)).toMatchObject({
        code: 1,
        err: "coordination-kit: project-candidate-revision-mismatch\n",
      });
      await setup(...approve, "--revision", refreshed.task.candidateRevision);
      await ok(OWNER, "task", "link-review", TASK, "--number", "4");

      // Simulate the provider merge after a human action and check the exact merge SHA.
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
      forge.verifyCi.mockImplementation((sha: string) =>
        Promise.resolve({ sha, state: sha === merge ? state : "passed" }),
      );
      expect(JSON.parse(await ok(OWNER, "task", "verify", TASK))).toMatchObject({
        ci: { sha: merge, state: "pending" },
        task: { mergedSha: merge, state: "merged" },
      });
      changed.integration.requiredChecks = ["landing-check"];
      writeFileSync(policyFile, JSON.stringify(changed));
      state = "passed";
      expect(JSON.parse(await ok(OWNER, "task", "verify", TASK))).toMatchObject({
        task: { mergedSha: merge, state: "landed" },
      });
      expect(forge.verifyCi).toHaveBeenLastCalledWith(merge, "main");
      expect(forgeTarget).toHaveBeenLastCalledWith(
        expect.objectContaining({ requiredChecks: ["landing-check"] }),
      );
      expect(forge.merge).not.toHaveBeenCalled();
    }
    expect(JSON.parse(await setup("task", "list"))).toMatchObject({
      tasks: [{ id: TASK, owner: "implementation", state: "landed" }],
    });
    if (mode === "chat") {
      await setup("work", "compact");
      await setup("work", "sync");
      const propose = ["task", "propose"] as const;
      const scope = ["--owner", "implementation", "--scope", "Declared scope"] as const;
      await setup(...propose, "old-prerequisite", ...scope, "--title", "Old prerequisite");
      await setup(
        ...propose,
        "dependent",
        ...scope,
        "--title",
        "Dependent work",
        "--depends-on",
        "old-prerequisite",
      );
      await setup("task", "approve", "dependent", "--approval", "chat:dependent-build");
      expect(
        await invoke(
          MAINTAINER,
          "task",
          "close",
          "old-prerequisite",
          "--as",
          "cancelled",
          "--reason",
          "Superseded scope",
          "--approval",
          "chat:decline",
        ),
      ).toMatchObject({
        code: 1,
        err: expect.stringContaining("project-task-not-cancellable: use --as declined"),
      });
      await setup(
        "task",
        "close",
        "old-prerequisite",
        "--as",
        "declined",
        "--reason",
        "Superseded scope",
        "--approval",
        "chat:decline",
      );
      expect(await invoke(OWNER, "task", "start", "dependent")).toMatchObject({ code: 1 });
      const replace = [
        "task",
        "replace-dependency",
        "dependent",
        "--dependency",
        "old-prerequisite",
        "--replacement",
        TASK,
        "--approval",
        "chat:replacement",
      ];
      expect(JSON.parse(await ok(OWNER, ...replace))).toMatchObject({ duplicate: false });
      expect(JSON.parse(await setup(...replace))).toMatchObject({ duplicate: true });
      expect(JSON.parse(await ok(OWNER, "task", "start", "dependent"))).toMatchObject({
        task: { dependsOn: [TASK], state: "in-progress" },
      });
      git("checkout", "-b", "task/dependent", "refs/remotes/origin/main");
      const dependentFile = join(repo, "docs", "work", "dependent.md");
      const dependent = await setup("task", "work-file", "dependent");
      const references = `\n\n## References\n\nDepends on: [${TASK}](${TASK}.md)`;
      expect(dependent).toContain(references + verification);
      const legacy = dependent
        .slice(0, dependent.indexOf(references))
        .replace(/^Approved: .+$/mu, (line) => `${line}\nDepends on: ${TASK}`);
      writeFileSync(dependentFile, `${legacy}\n`);
      git("add", dependentFile);
      git("commit", "-m", "Preserve legacy dependency references");
      const prepareDependent = async () => {
        const sha = git("rev-parse", "HEAD");
        await ok(OWNER, "task", "review", "dependent", "--head", sha);
        return requestReady(sha, "dependent", "task/dependent");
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
      git("commit", "-m", "Link the dependency and fill in verification");
      expect(await prepareDependent()).toMatchObject({ code: 0, err: "" });
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

it.each(["chat", "pr-squash", "pr-merge"] as const)(
  "runs standalone %s review through exact landing",
  exactLanding,
);

it("keeps external task files private through readiness and a source-only merge", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "ck-external-task-"));
  try {
    const repo = join(scratch, "source");
    const external = join(scratch, "private");
    const reviewerBin = join(scratch, "reviewer-bin");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("init", "--bare", join(scratch, "remote"));
    git("config", "user.name", "Test Maintainer");
    git("config", "user.email", "maintainer@example.test");
    git("remote", "add", "origin", join(scratch, "remote"));
    git("commit", "--allow-empty", "-m", "Base");
    git("push", "-u", "origin", "main");

    const invoke = async (...args: string[]) => {
      let out = "";
      let err = "";
      const code = await main(
        {
          cwd: repo,
          env: {
            ...process.env,
            CODEX_THREAD_ID: MAINTAINER,
            PATH: `${reviewerBin}:${process.env.PATH ?? ""}`,
          },
          err: (value) => {
            err += value;
          },
          out: (value) => {
            out += value;
          },
        },
        ["--external-root", external, ...args],
      );
      return { code, err, out };
    };
    const ok = async (...args: string[]) => {
      const result = await invoke(...args);
      expect(result).toMatchObject({ code: 0, err: "" });
      return JSON.parse(result.out);
    };

    await ok("init", "--project", "product", "--role", "maintainer", "--review", "off");
    await ok(
      "project",
      "register",
      "--role",
      "maintainer",
      "--harness",
      "codex",
      "--native-id",
      MAINTAINER,
    );
    await ok(
      "task",
      "propose",
      TASK,
      "--owner",
      "maintainer",
      "--title",
      "Fix input",
      "--scope",
      "Reject blank input.",
      "--ai-review",
      "required",
    );
    await ok("task", "approve", TASK, "--approval", "chat:build");
    await ok("task", "start", TASK);
    git("checkout", "-b", "task/input");
    writeFileSync(join(repo, "input.txt"), "fixed\n");
    git("add", "input.txt");
    git("commit", "-m", "Fix input");
    const head = git("rev-parse", "HEAD");
    const ready = [
      "task",
      "ready",
      TASK,
      "--branch",
      "task/input",
      "--head",
      head,
      "--summary",
      "Input validated",
      "--evidence",
      "checks:focused",
    ];
    expect(await invoke(...ready)).toMatchObject({
      err: "coordination-kit: project-work-file-required\n",
    });
    const { path } = await ok("task", "work-file", TASK, "--write");
    expect(path).toBe(join(external, "docs", "work", `${TASK}.md`));
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    mkdirSync(reviewerBin);
    writeFileSync(
      join(reviewerBin, "codex"),
      [
        "#!/bin/sh",
        "set -eu",
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = --output-last-message ]; then report="$2"; fi',
        "  shift",
        "done",
        'grep -F "Reject blank input." >/dev/null',
        "printf '%s\\n' '{\"findings\":[]}' > \"$report\"",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const skill = join(external, "review.md");
    writeFileSync(skill, "Review correctness.\n");
    writeFileSync(
      join(external, "coordination-kit-review.json"),
      JSON.stringify({
        reviewers: [{ model: "fixture", name: "correctness", skill: "review.md" }],
        required: false,
        rounds: 2,
      }),
    );
    const review = () => ok("task", "review", TASK, "--head", head);
    expect(await review()).toMatchObject({ status: "passed" });
    writeFileSync(skill, "Check correctness and regressions.\n");
    const base = git("rev-parse", "origin/main");
    expect(await invoke(...ready)).toMatchObject({
      err: expect.stringContaining(
        `ai-review-required: run coordination-kit task review ${TASK} --base ${base} --head ${head}`,
      ),
    });
    expect(await review()).toMatchObject({ status: "passed" });
    expect(await ok(...ready)).toMatchObject({
      changedPaths: ["input.txt"],
      task: { state: "ready" },
    });
    const refused = await Promise.all([
      invoke("task", "open-review", TASK),
      invoke("task", "link-review", TASK, "--number", "1"),
    ]);
    for (const result of refused) {
      expect(result).toMatchObject({ code: 1, err: expect.stringMatching(/external/u) });
    }
    git("config", "push.followTags", "true");
    git("tag", "-a", "local-only", "-m", "Local tag", head);
    writeFileSync(skill, "Check correctness, regressions and evidence.\n");
    git("update-ref", "-d", "refs/remotes/origin/main");
    expect(await invoke("task", "merge", TASK)).toMatchObject({
      code: 1,
      err: expect.stringContaining(
        `ai-review-required: run coordination-kit task review ${TASK} --base `,
      ),
    });
    expect(await review()).toMatchObject({ status: "passed" });
    expect(await ok("task", "merge", TASK)).toMatchObject({ submitted: true });
    expect(git("rev-parse", "origin/main")).toBe(head);
    expect(git("ls-remote", "origin", "refs/tags/*")).toBe("");
    expect(await ok("task", "verify", TASK, "--evidence", "checks:landed")).toMatchObject({
      task: { mergedSha: head, state: "landed" },
    });
    expect(git("ls-tree", "-r", "--name-only", head)).toBe("input.txt");
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
