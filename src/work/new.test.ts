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
    // The first role is the project's default role.
    writeFileSync(join(repo, ".gitignore"), "/.*-kit/\n.worktrees/\n");
    expect(
      await run(repo, "init", "--project", "sample", "--role", "reviewer", "--role", "maintainer"),
    ).toMatchObject({ code: 0 });
    // The owner is the name of a role of the item's project, never an address.
    expect(
      await run(repo, "work", "new", "sample-0001", "--role", "nobody", ...scope),
    ).toMatchObject({ code: 3, err: refusalLine("project-owner-unconfigured") });
    expect(
      await run(repo, "work", "new", "sample-0001", "--role", "sample/reviewer", ...scope),
    ).toMatchObject({ code: 2 });
    const unprinted = await run(
      repo,
      "work",
      "new",
      "sample-0001",
      "--role",
      "DO_NOT_PRINT",
      ...scope,
    );
    expect(unprinted.code).toBe(2);
    expect(unprinted.err).not.toContain("DO_NOT_PRINT");
    // A malformed work ID, project or parent is a usage error that names the accepted form.
    const usage = async (form: string, ...argv: string[]) => {
      const result = await run(repo, "work", ...argv);
      expect(result, argv.join(" ")).toMatchObject({ code: 2, json: null });
      expect(result.err, argv.join(" ")).toContain(`coordination-kit: ${form}\n`);
    };
    const newForm = "a prefix, a dash and four or more digits, such as ck-0001";
    await usage(`WORK must be [PROJECT:]PREFIX-NNNN: ${newForm}`, "new", "other", ...scope);
    await usage("WORK must be [PROJECT:]ID, such as ck-0001", "show", "Not A Ref");
    await usage("WORK must be [PROJECT:]ID, such as ck-0001", "show", "sample");
    await usage("WORK must be [PROJECT:]ID, such as ck-0001", "show", "Bad:sample-0001");
    await usage("WORK must be [PROJECT:]ID, such as ck-0001", "show", "bad/project:sample-0001");
    await usage(`WORK must be [PROJECT:]PREFIX-NNNN: ${newForm}`, "new", "Bad:", ...scope);
    await usage(
      "--parent must be [PROJECT:]ID, such as ck-0001",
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
    // The first ID comes from the project's short name.
    expect(await run(repo, "work", "new", ...scope)).toEqual({
      code: 0,
      err: "",
      json: {
        project: "sample",
        branch: "main",
        id: "sample-0001",
        next: "work take sample:sample-0001",
        path,
        schema: 2,
        status: "proposed",
        sync: null,
        workspace: repo,
      },
    });
    expect(readFileSync(path, "utf8")).toContain(
      "status: proposed\nrole: reviewer\n---\n\n## Scope\n\nCheck.\n",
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
      await run(repo, "work", "new", "sample-0002", ...scope, "--role", "maintainer", ...approval),
    ).toMatchObject({ code: 0, json: { status: "approved" } });
    expect(readFileSync(join(repo, "docs", "work", "sample-0002.md"), "utf8")).toContain(
      "status: approved\napproved: user, 2026-12-18\nrole: maintainer\n",
    );
    // A scope from a file keeps its lines, but starts no section.
    const fromFile = async (text: string, ...options: string[]) => {
      writeFileSync(join(scratch, "scope.md"), text);
      const argv = ["work", "new", "sample-0008", "--title", "Review", ...options];
      return run(repo, ...argv, "--scope-file", "../scope.md");
    };
    const invalid = { code: 3, err: refusalLine("scope-invalid") };
    for (const text of [
      "# One",
      "a\n## Two\n",
      "```\n## Two\n```\n",
      "a\n   ## Two\n",
      " # One\n",
      "Decisions\n---------\n",
      "a\n\nOne\n  ===\nb",
      "a\r\nb\n",
      "a\0b\n",
      "x".repeat(4001),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await fromFile(text), text.slice(0, 20)).toMatchObject(invalid);
    }
    expect(await fromFile("Check.", "--scope", "Check.")).toMatchObject({ code: 2 });
    const long = "x".repeat(201);
    expect(await run(repo, "work", "new", "--title", long, ...scope.slice(2))).toMatchObject({
      err: refusalLine("title-invalid"),
    });
    expect(await run(repo, "work", "new", ...scope, "--approved", long)).toMatchObject({
      err: refusalLine("approval-invalid"),
    });
    expect(await run(repo, "work", "new", ...scope.slice(0, 3), "a\nb")).toMatchObject(invalid);
    const listed = `Check.\n\n- One: \`#2\`\n- Two\n\n---\n\n### Part\n\n${"x".repeat(3000)}`;
    const full = `${listed}${"x".repeat(3999 - listed.length)}\u{1F600}`;
    expect(await fromFile(`${full}\n`)).toMatchObject({ code: 0 });
    const multiline = join(repo, "docs", "work", "sample-0008.md");
    expect(readFileSync(multiline, "utf8")).toContain(`\n## Scope\n\n${full}\n\n## Decisions\n`);
    expect(checkWork("test-host", repo)).toMatchObject({ findings: [], ok: true });
    rmSync(multiline);
    writeFileSync(join(scratch, "scope.md"), Buffer.from([0xff]));
    const argv = ["work", "new", "sample-0008", "--title", "Review", "--scope-file", "../scope.md"];
    expect(await run(repo, ...argv)).toMatchObject({ err: refusalLine("text-encoding-invalid") });
    const plain = readFileSync(path, "utf8");
    expect(await run(repo, "work", "new", "sample-0009", ...scope, "--plan")).toMatchObject({
      code: 0,
    });
    const planned = join(repo, "docs", "work", "sample-0009.md");
    const [front, rest] = readFileSync(planned, "utf8").split(/## Plan\n\n<!-- .* -->\n\n/u);
    expect(front).toMatch(/\nplan: required\nrole: reviewer\n---\n\n## Scope\n\nCheck\.\n\n$/u);
    expect(`${front}${rest}`.replace("plan: required\n", "")).toBe(
      plain.replace("sample-0001", "sample-0009"),
    );
    expect(checkWork("test-host", repo)).toMatchObject({ findings: [], ok: true });
    rmSync(planned);
    // A review needs a harness that reviews.
    const reviewed = ["work", "new", "sample-0009", ...scope, "--review"];
    const unnamed = await run(repo, ...reviewed);
    expect(unnamed.code).not.toBe(0);
    expect(unnamed.err).toContain("/projects/sample/review: names no harness");
    expect(existsSync(planned)).toBe(false);
    const configFile = join(repo, "coordination-kit.json");
    const config = readFileSync(configFile, "utf8");
    const configure = (settings: object) => {
      const changed = JSON.parse(config);
      Object.assign(changed.projects.sample, settings);
      writeFileSync(configFile, JSON.stringify(changed));
    };
    const fields = async (...options: string[]) => {
      expect(await run(repo, "work", "new", "sample-0009", ...scope, ...options)).toMatchObject({
        code: 0,
      });
      expect(checkWork("test-host", repo)).toMatchObject({ findings: [], ok: true });
      const text = readFileSync(planned, "utf8");
      rmSync(planned);
      return [...text.matchAll(/^(?:plan|review): .*|^## Plan$/gmu)].map(([line]) => line);
    };
    configure({ review: { harness: "claude" } });
    expect(await fields()).toEqual([]);
    expect(await fields("--review")).toEqual(["review: required"]);
    const both = ["plan: required", "review: required", "## Plan"];
    expect(await fields("--plan", "--review")).toEqual(both);
    configure({ plan: { required: true }, review: { harness: "claude", required: true } });
    expect(await fields()).toEqual(both);
    writeFileSync(configFile, config);
    // The item exists once its work file is on the default branch.
    expect(await run(repo, "work", "take", "sample-0001")).toMatchObject({
      code: 3,
      err:
        '{"error":"work-file-missing","reason":"docs/work/sample-0001.md is not committed on ' +
        'branch main of project sample; a work file counts once it is committed there"}\n',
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
      "2 work items in sample\n- sample:sample-0001 proposed: Review\n" +
        "- sample:sample-0002 approved: Review\n",
    );
    expect(await run(repo, "work", "new", "sample-0001", ...scope)).toMatchObject({
      code: 3,
      err: '{"error":"work-file-exists","reason":"the item has a work file on the default branch"}\n',
    });
    // Without an ID the kit takes the next one: of the default branch, then of the working tree,
    // the store and the summaries, whose items may have no file left.
    const next = async (...project: string[]) =>
      ((await run(linked, "work", "new", ...project, ...scope)).json as { id: string }).id;
    expect(await next()).toBe("sample-0003");
    expect(await next("sample:")).toBe("sample-0004");
    expect(await run(repo, "work", "new", "ab-0006", ...scope)).toMatchObject({ code: 0 });
    expect(await next()).toBe("ab-0007");
    const save = (message: string) => {
      git("add", "-A", "docs");
      git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", message);
    };
    save("Add ab-0006");
    const start = await run(repo, "work", "block", "ab-0006", "--reason", "Waits");
    expect(start).toMatchObject({ code: 0 });
    rmSync(join(linked, "docs", "work", "ab-0007.md"));
    rmSync(join(repo, "docs", "work", "ab-0006.md"));
    save("Remove ab-0006");
    expect(await next()).toBe("ab-0007");
    mkdirSync(join(repo, "docs", "summaries"));
    writeFileSync(join(repo, "docs", "summaries", "README.md"), "---\ncovers: ab-0040\n---\n");
    save("Summarize ab-0040");
    expect(await next()).toBe("ab-0041");
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
});
