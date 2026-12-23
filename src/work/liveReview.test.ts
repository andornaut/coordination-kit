import {} from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {} from "../adapters/claude/testFixture.ts";
import {} from "../adapters/shared/wakeFile.ts";
import { main } from "../cli.ts";
import {} from "../commands/args.ts";
import { EXIT_INVALID, EXIT_OK } from "../core/cli/io.ts";
import {} from "../core/configuration/layout.ts";
import type {} from "../core/git.ts";
import {} from "../core/testFixtures.ts";
import {} from "../registry/testRegistry.ts";
import {} from "../store/db.ts";
import {} from "../store/decisions/questions.ts";
import {} from "../store/messages/testInbox.ts";
import {} from "../store/sessions/identity.ts";
import {} from "../store/testStore.ts";
import {} from "../store/types.ts";
import {} from "./apps.ts";
import { workReady, workTake } from "./live.ts";
import {
  candidateWorktree,
  codexKit,
  commit,
  git,
  IDS,
  itemOf,
  KIT,
  kitFixture,
  live,
  liveIo,
  nameDefaultBranch,
  refusal,
  REVIEW_POLICY,
  reviewerIo,
} from "./testLive.ts";

describe("work review and the AI review gate of work ready", () => {
  it("exits 0 for an AI review the configuration turns off", async () => {
    const fixture = kitFixture();
    const io = liveIo(fixture, fixture.kit);
    expect(await main(io, ["--format=json", "work", "review", "sk-0001"]), io.output().err).toBe(
      EXIT_OK,
    );
    expect(JSON.parse(io.output().out)).toEqual({
      next: `work ready ${KIT}:sk-0001 --summary TEXT --evidence REF`,
      schema: 1,
      status: "off",
    });
  });

  it("exits 1 after an AI review with blocking findings, with nothing on stderr", async () => {
    const fixture = kitFixture(codexKit);
    commit(fixture.kit, "Enable review on main", {
      "SKILL.md": "Trusted criteria",
      "coordination-kit.json": JSON.stringify({
        review: [
          {
            type: "ai",
            blockOnFail: true,
            runByDefault: true,
            reviewers: [{ model: { codex: "test-model" }, name: "reviewer", skill: "SKILL.md" }],
            maxRounds: 2,
          },
        ],
      }),
    });
    const candidate = candidateWorktree(fixture, fixture.kit);
    commit(candidate, "Candidate", { "change.txt": "candidate diff" });
    const finding = {
      description: "Wrong",
      evidence: "change.txt",
      id: "f1",
      location: "change.txt:1",
      severity: "blocking",
    };
    const bin = join(fixture.root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "codex"),
      [
        "#!/usr/bin/env node",
        'import("node:fs").then((fs) => {',
        "const args = process.argv.slice(2);",
        'fs.readFileSync(0, "utf8");',
        `fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], ${JSON.stringify(
          JSON.stringify({ findings: [finding] }),
        )});`,
        "});",
      ].join("\n"),
      { mode: 0o700 },
    );
    const kit = live(fixture, undefined, candidate);
    await workTake(kit, itemOf(kit, KIT, "sk-0001"), { session: KIT });
    const io = liveIo(fixture, candidate);
    const withProvider = {
      ...io,
      env: { ...io.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${io.env.PATH}` },
    };
    expect(await main(withProvider, ["--format=json", "work", "review", "sk-0001"])).toBe(
      EXIT_INVALID,
    );
    expect(io.output().err).toBe("");
    expect(JSON.parse(io.output().out)).toMatchObject({ status: "findings" });
    // The text gives each finding on one line, with its evidence below.
    const plain = liveIo(fixture, candidate);
    const plainEnv = { ...plain.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${plain.env.PATH}` };
    expect(await main({ ...plain, env: plainEnv }, ["work", "review", "sk-0001"])).toBe(
      EXIT_INVALID,
    );
    expect(plain.output().out).toMatch(/^AI review found problems to fix, round \d\n/u);
    expect(plain.output().out).toContain(
      "error: change.txt:1: Wrong, from reviewer (f1)\n    change.txt\n",
    );
    // A provider failure stays transient: exit 1 with its code on stderr.
    commit(candidate, "Fix", { "change.txt": "fixed diff" });
    writeFileSync(join(bin, "codex"), "#!/usr/bin/env node\nprocess.exit(1);\n", { mode: 0o700 });
    const failed = liveIo(fixture, candidate);
    const env = { ...failed.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${failed.env.PATH}` };
    expect(await main({ ...failed, env }, ["--format=json", "work", "review", "sk-0001"])).toBe(
      EXIT_INVALID,
    );
    expect(failed.output().err).toBe(
      "coordination-kit: ai-review-provider-failure: reviewer: codex-failed: codex exited with status 1\n",
    );
  });

  it("requires an exact AI review of the caller's checkout before ready", async () => {
    const fixture = kitFixture(codexKit);
    commit(fixture.kit, "Enable review on main", REVIEW_POLICY);
    const candidate = candidateWorktree(fixture, fixture.kit);
    const cwd = join(candidate, "docs");
    const kit = live(fixture, undefined, cwd);
    const item = itemOf(kit, KIT, "sk-0001");
    const sha = commit(candidate, "Candidate", { "change.txt": "candidate diff" });
    const bin = join(fixture.root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "codex"),
      [
        "#!/usr/bin/env node",
        'import("node:fs").then((fs) => {',
        "const args = process.argv.slice(2);",
        'const prompt = fs.readFileSync(0, "utf8");',
        'for (const flag of ["read-only", "shell_tool", "test-model"]) if (!args.includes(flag)) process.exit(1);',
        'if (!prompt.includes("Trusted criteria") || !prompt.includes("candidate diff")) process.exit(1);',
        'fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ findings: [] }));',
        "});",
      ].join("\n"),
      { mode: 0o700 },
    );
    await workTake(kit, item, { session: KIT });
    expect(await refusal(() => workReady(kit, item))).toBe("ai-review-required");
    await expect(workReady(live(fixture), item)).rejects.toMatchObject({
      code: "work-checkout-mismatch",
      reason:
        `expected a worktree of ${realpathSync(fixture.kit)}, such as .worktrees/${item.id} ` +
        `on branch ${item.id}; found ${realpathSync(fixture.root)} on branch main`,
    });
    const io = liveIo(fixture, cwd);
    // A Codex caller's review runs the Codex provider.
    const withProvider = {
      ...io,
      env: { ...io.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${io.env.PATH}` },
    };
    const exit = await main(withProvider, ["--format=json", "work", "review", item.id]);
    expect(exit, JSON.stringify(io.output())).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect((await workReady(kit, item)).record.state).toBe("ready");
    commit(candidate, "Different candidate", { "change.txt": "new change" });
    expect(await refusal(() => workReady(kit, item))).toBe("ai-review-required");
  });

  it("reviews work files on the default branch the remote's HEAD names", async () => {
    const fixture = kitFixture(codexKit);
    git(fixture.kit, "branch", "-m", "main", "trunk");
    nameDefaultBranch(fixture.kit, "trunk");
    commit(fixture.kit, "Enable review on trunk", REVIEW_POLICY);
    git(fixture.kit, "checkout", "-q", "-b", "candidate");
    const sha = commit(fixture.kit, "Candidate", { "change.txt": "candidate diff" });
    const kit = live(fixture, undefined, fixture.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, item, { session: KIT });
    expect(await refusal(() => workReady(kit, item))).toBe("ai-review-required");
    const io = reviewerIo(fixture, fixture.kit, "Approved item");
    expect(await main(io, ["--format=json", "work", "review", item.id]), io.output().err).toBe(
      EXIT_OK,
    );
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect((await workReady(kit, item)).record.state).toBe("ready");
  });
});
