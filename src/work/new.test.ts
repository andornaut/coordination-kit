import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../cli.ts";
import { checkWork } from "../workfiles/check.ts";

it("writes a new item's work file for its owner and refuses a linked root", async () => {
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
    const scope = ["--title", "Review", "--scope", "Check."];
    // The first role is the app's default role.
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect(
      await run(repo, "init", "--app", "sample", "--role", "reviewer", "--role", "maintainer"),
    ).toMatchObject({ code: 0 });
    expect(
      await run(repo, "work", "new", "sample-0001", "--owner", "sample", ...scope),
    ).toMatchObject({ code: 3, err: '{"error":"app-owner-unconfigured"}\n' });
    // The owner is an address of the item's app, never a bare role name.
    expect(
      await run(repo, "work", "new", "sample-0001", "--owner", "reviewer", ...scope),
    ).toMatchObject({ code: 3, err: '{"error":"app-owner-unconfigured"}\n' });
    expect(
      await run(repo, "work", "new", "sample-0001", "--owner", "sample/Reviewer", ...scope),
    ).toMatchObject({ code: 2, err: expect.stringContaining("contains an uppercase letter") });
    expect(await run(repo, "work", "new", "other", ...scope)).toMatchObject({
      code: 3,
      err:
        '{"error":"invalid-work-id","reason":"other is not a work ID: a prefix, a dash and four ' +
        'or more digits"}\n',
    });
    const path = join(repo, "docs", "work", "sample-0001.md");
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
      "status: proposed\nowner: sample/reviewer\n---\n\n## Scope\n\nCheck.\n",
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
        "--owner",
        "sample/maintainer",
        ...approval,
      ),
    ).toMatchObject({ code: 0, json: { status: "approved" } });
    expect(readFileSync(join(repo, "docs", "work", "sample-0002.md"), "utf8")).toContain(
      "status: approved\napproved: user, 2026-12-18\nowner: sample/maintainer\n",
    );
    expect(checkWork("test-host", repo)).toMatchObject({ findings: [], ok: true });
    // The item exists once its work file is on the default branch.
    expect(await run(repo, "work", "take", "sample-0001")).toMatchObject({
      code: 3,
      err: '{"error":"work-file-missing"}\n',
    });

    git("add", "coordination-kit.json", ".gitignore", "docs");
    git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "init");
    const linked = join(scratch, "linked");
    git("worktree", "add", "-q", "--detach", linked, "HEAD");
    expect(await run(linked, "work", "list")).toEqual({
      code: 3,
      err: '{"error":"app-primary-root-required","reason":"use --root with the primary checkout"}\n',
      json: null,
    });
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
    expect(await run(linked, "work", "list", "--root", repo)).toMatchObject({
      code: 0,
      json: {
        items: [
          { id: "sample-0001", milestone: "proposed", owner: "sample/reviewer" },
          { id: "sample-0002", milestone: "approved", owner: "sample/maintainer" },
        ],
      },
    });
    expect(await run(repo, "work", "new", "sample-0001", ...scope)).toMatchObject({
      code: 3,
      err: '{"error":"work-file-exists","reason":"the item has a work file on the default branch"}\n',
    });
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
