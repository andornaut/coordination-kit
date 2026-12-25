import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../cli.ts";
import { refusalLine } from "../testCli.ts";
import { checkWork } from "../workfiles/check.ts";

it("writes a new item's work file for its owner and lists it from a linked worktree", async () => {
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
        args.includes("--format=text") ? args : ["--format=json", ...args],
      );
      // A text report stays as printed.
      const json = out === "" ? null : out.startsWith("{") ? (JSON.parse(out) as unknown) : out;
      return { code, err, json };
    };
    const scope = ["--title", "Review", "--scope", "Check."];
    // The first crew is the app's default crew.
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect(
      await run(repo, "init", "--app", "sample", "--crew", "reviewer", "--crew", "maintainer"),
    ).toMatchObject({ code: 0 });
    // The owner is an address of the item's app, never a bare crew name.
    expect(
      await run(repo, "work", "new", "sample-0001", "--crew", "reviewer", ...scope),
    ).toMatchObject({ code: 3, err: refusalLine("app-owner-unconfigured") });
    expect(
      await run(repo, "work", "new", "sample-0001", "--crew", "sample/Reviewer", ...scope),
    ).toMatchObject({ code: 2, err: expect.stringContaining("contains an uppercase letter") });
    // A malformed work ID, parent or --ai-review is a usage error that names the accepted form.
    const usage = async (form: string, ...argv: string[]) => {
      const result = await run(repo, "work", ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: 2, json: null });
      expect(result.err, argv.join(" ")).toContain(`coordination-kit: ${form}\n`);
    };
    const newForm = "a prefix, a dash and four or more digits, such as ck-0001";
    await usage(`WORK must be [APP:]PREFIX-NNNN: ${newForm}`, "new", "other", ...scope);
    await usage(
      "--ai-review must be required or off",
      ...["new", "sample-0001", "--ai-review", "always", ...scope],
    );
    await usage("WORK must be [APP:]ID, such as ck-0001", "show", "Not A Ref");
    await usage(
      "--parent must be [APP:]ID, such as ck-0001",
      ...["take", "sample-0001", "--parent", ":x"],
    );
    const path = join(repo, "docs", "work", "sample-0001.md");
    // Text that `check` rejects in a work file is refused before the file exists.
    const id = "00000000-0000-4000-8000-000000000001";
    const refusals = [
      ["--title", `Handle ${id}`, "a UUID"],
      ["--scope", "Read /home/someone/notes.", "a home-directory path"],
      ["--approved", `message ${id}`, "a UUID"],
    ] as const;
    await Promise.all(
      refusals.map(async ([option, value, kind]) => {
        const given = { "--scope": "Check.", "--title": "Review", [option]: value };
        const argv = Object.entries(given).flat();
        const refused = await run(repo, "work", "new", "sample-0001", ...argv);
        expect(refused, option).toMatchObject({ code: 3, json: null });
        expect(refused.err, option).toContain(
          `"text-not-public","reason":"${option} contains ${kind}`,
        );
      }),
    );
    expect(existsSync(path)).toBe(false);
    expect(await run(repo, "work", "new", "sample-0001", ...scope)).toEqual({
      code: 0,
      err: "",
      json: {
        app: "sample",
        id: "sample-0001",
        next: "work take sample:sample-0001",
        path,
        schema: 1,
        status: "proposed",
        sync: null,
      },
    });
    expect(readFileSync(path, "utf8")).toContain(
      "status: proposed\ncrew: sample/reviewer\n---\n\n## Scope\n\nCheck.\n",
    );
    // No design page or index: the work file is the only file written.
    expect(readFileSync(path, "utf8")).toContain("## References\n\nNone yet.\n");
    expect(existsSync(join(repo, "docs", "design"))).toBe(false);
    expect(await run(repo, "work", "new", "sample-0001", ...scope)).toMatchObject({
      code: 3,
      err: '{"error":"work-file-exists","reason":"the worktree has a work file for the item"}\n',
    });
    const approval = ["--approved", "user, 2026-12-18"];
    expect(
      await run(
        repo,
        "work",
        "new",
        "sample-0002",
        ...scope,
        "--crew",
        "sample/maintainer",
        ...approval,
      ),
    ).toMatchObject({ code: 0, json: { status: "approved" } });
    expect(readFileSync(join(repo, "docs", "work", "sample-0002.md"), "utf8")).toContain(
      "status: approved\napproved: user, 2026-12-18\ncrew: sample/maintainer\n",
    );
    expect(checkWork("test-host", repo)).toMatchObject({ findings: [], ok: true });
    // The item exists once its work file is on the default branch.
    expect(await run(repo, "work", "take", "sample-0001")).toMatchObject({
      code: 3,
      err:
        '{"error":"work-file-missing","reason":"docs/work/sample-0001.md is not committed on ' +
        'branch main of app sample; a work file counts once it is committed there"}\n',
    });

    git("add", "coordination-kit.json", ".gitignore", "docs");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
    const linked = join(scratch, "linked");
    git("worktree", "add", "-q", "--detach", linked, "HEAD");
    // A linked worktree resolves to the primary checkout and its store.
    expect(await run(linked, "work", "list")).toMatchObject({
      code: 0,
      json: {
        items: [
          { id: "sample-0001", milestone: "proposed", owner: "sample/reviewer" },
          { id: "sample-0002", milestone: "approved", owner: "sample/maintainer" },
        ],
      },
    });
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
    // The report for a person lists the same items.
    expect((await run(repo, "work", "list", "--format=text")).json).toBe(
      "2 work items\n- sample:sample-0001 proposed: Review\n" +
        "- sample:sample-0002 approved: Review\n",
    );
    expect(await run(repo, "work", "new", "sample-0001", ...scope)).toMatchObject({
      code: 3,
      err: '{"error":"work-file-exists","reason":"the item has a work file on the default branch"}\n',
    });
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
