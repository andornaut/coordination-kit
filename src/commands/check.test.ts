import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED } from "../core/cli/io.ts";

const scratches: string[] = [];

afterEach(() => {
  for (const path of scratches.splice(0)) {
    rmSync(path, { force: true, recursive: true });
  }
});

function work(id: string, status: string): string {
  return [
    "---",
    `id: ${id}`,
    `title: Item ${id}`,
    `status: ${status}`,
    "---",
    "",
    "## Scope",
    "",
    "Fixture.",
    "",
  ].join("\n");
}

/** Two projects sharing one checkout: alpha at the root and beta in a subdirectory. */
function fixture(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ck-check-"));
  scratches.push(root);
  const all: Record<string, string> = {
    "projects/beta/docs/work/be-0001.md": work("be-0001", "approved"),
    "coordination-kit.json": `${JSON.stringify({
      projects: { alpha: { path: "." }, beta: { path: "projects/beta" } },
      schema: 4,
    })}\n`,
    "docs/work/al-0001.md": work("al-0001", "approved"),
    "docs/work/al-0002.md": work("al-0002", "done"),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Fixture");
  // The checkout's one remote names the default branch.
  git("remote", "add", "origin", join(root, "unused-remote"));
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("remote", "set-head", "origin", "main");
  return root;
}

interface Printed {
  readonly projects: { readonly project: string }[];
  readonly problems: { readonly subject: string; readonly code: string; readonly path: string }[];
}

function withoutSubject(problem: object) {
  return Object.fromEntries(Object.entries(problem).filter(([key]) => key !== "subject"));
}

/**
 * Each checked project's problems, in project order, without the `subject` that names the project.
 */
function byProject(json: Printed) {
  return json.projects.map(({ project }) =>
    json.problems.filter(({ subject }) => subject === project).map(withoutSubject),
  );
}

async function check(cwd: string, ...args: string[]) {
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
    ["check", "--format=json", ...args],
  );
  return { code, err, json: out === "" ? null : JSON.parse(out) };
}

it("checks every project in a shared checkout", async () => {
  const root = fixture();
  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_OK, err: "" });
  expect(result.json).toMatchObject({
    projects: [
      { project: "alpha", path: root, workItems: 2 },
      { project: "beta", path: join(root, "projects/beta"), workItems: 1 },
    ],
    ok: true,
    problems: [],
    schema: 2,
    warnings: [],
  });
  expect(Object.keys(result.json)[0]).toBe("schema");
  // Named projects are checked once each, in the order given.
  expect((await check(root, "beta", "alpha", "beta")).json).toMatchObject({
    projects: [{ project: "beta" }, { project: "alpha" }],
    ok: true,
  });
});

it("refuses a reviewer's string model as config-invalid", async () => {
  const reviewer = { name: "correctness", instructions: "REVIEW.md" };
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      projects: { alpha: { path: "." }, beta: { path: "projects/beta" } },
      review: [
        {
          blockOnFail: true,
          maxRounds: 1,
          reviewers: [
            { ...reviewer, model: { codex: "gpt-6.3-astra" } },
            { ...reviewer, model: "gpt-6.3-astra", name: "tests" },
          ],
          runByDefault: true,
          type: "ai",
        },
      ],
      schema: 4,
    })}\n`,
  });
  const result = await check(root);
  expect(result.code).toBe(EXIT_REFUSED);
  expect(JSON.parse(result.err)).toMatchObject({
    error: "config-invalid",
    reason: expect.stringContaining("/review/0/reviewers/1/model: must be an object") as string,
  });
});

it("reports a remote without a HEAD ref until set-head names the default branch", async () => {
  const root = fixture();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("remote", "set-head", "origin", "--delete");
  const unresolved = await check(root);
  expect(unresolved).toMatchObject({ code: EXIT_INVALID, json: { ok: false } });
  const finding = {
    code: "branch-unresolved",
    message: expect.stringContaining("run git remote set-head origin --auto") as string,
    path: ".",
  };
  expect(byProject(unresolved.json)).toEqual([[finding], [finding]]);
  git("remote", "set-head", "origin", "main");
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
});

it("reports a checkout with several remotes without their URLs, and warns of one without any", async () => {
  const root = fixture();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("remote", "add", "upstream", "https://example.test/secret-path.git");
  const several = await check(root, "alpha");
  expect(several).toMatchObject({ code: EXIT_INVALID });
  expect(byProject(several.json)[0]).toEqual([
    {
      code: "remote-ambiguous",
      message: expect.stringContaining("several Git remotes (origin, upstream)") as string,
      path: ".",
    },
  ]);
  expect(JSON.stringify(several.json)).not.toContain("secret-path");
  git("remote", "remove", "origin");
  git("remote", "remove", "upstream");
  const none = await check(root, "alpha");
  expect(none).toMatchObject({
    code: EXIT_OK,
    json: {
      ok: true,
      problems: [],
      warnings: [
        {
          code: "remote-missing",
          message: expect.stringContaining("no Git remote") as string,
          path: ".",
          subject: "alpha",
        },
      ],
    },
  });
});

it("reports each declared role without its instructions file in its instructions root", async () => {
  const config = (roots: { top?: string; beta?: string } = {}) =>
    `${JSON.stringify({
      projects: {
        alpha: { path: "." },
        beta: {
          defaultRole: "art",
          path: "projects/beta",
          roles: ["art", "tech"],
          ...(roots.beta === undefined ? {} : { instructionsRoot: roots.beta }),
        },
      },
      ...(roots.top === undefined ? {} : { instructionsRoot: roots.top }),
      schema: 4,
    })}\n`;
  const root = fixture({ "coordination-kit.json": config() });
  const instructions = (json: Printed) =>
    byProject(json).map((problems) =>
      problems.filter(({ code }) => code.startsWith("instructions-")),
    );

  // Without either key the root is docs/roles: each declared role without its file is a finding,
  // even when the directory is missing; the single-role project needs none.
  const unset = await check(root);
  expect(unset).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(instructions(unset.json)).toEqual([
    [],
    ["art", "tech"].map((address) => ({
      code: "instructions-missing",
      message: `role beta/${address} has no instructions: create ${join(root, `docs/roles/${address}.md`)}`,
      path: `../../docs/roles/${address}.md`,
    })),
  ]);
  expect((await check(root, "alpha")).code).toBe(EXIT_OK);
  mkdirSync(join(root, "docs/roles"), { recursive: true });
  writeFileSync(join(root, "docs/roles/art.md"), "# art\n");
  expect(instructions((await check(root)).json)[1]!.map(({ path }) => path)).toEqual([
    "../../docs/roles/tech.md",
  ]);

  // A configured top-level root replaces the default; the file must exist in it.
  writeFileSync(join(root, "coordination-kit.json"), config({ top: "shared/roles" }));
  mkdirSync(join(root, "shared/roles"), { recursive: true });
  writeFileSync(join(root, "shared/roles/art.md"), "# art\n");
  const missing = await check(root);
  expect(missing.code).toBe(EXIT_INVALID);
  expect(instructions(missing.json)).toEqual([
    [],
    [
      {
        code: "instructions-missing",
        message: `role beta/tech has no instructions: create ${join(root, "shared/roles/tech.md")}`,
        path: "../../shared/roles/tech.md",
      },
    ],
  ]);
  writeFileSync(join(root, "shared/roles/tech.md"), "# tech\n");
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });

  // The project's own root overrides the top-level one.
  writeFileSync(
    join(root, "coordination-kit.json"),
    config({ beta: "projects/beta/instructions", top: "shared/roles" }),
  );
  const own = await check(root);
  expect(own.code).toBe(EXIT_INVALID);
  expect(instructions(own.json)[1]!.map(({ path }) => path)).toEqual([
    "instructions/art.md",
    "instructions/tech.md",
  ]);
  mkdirSync(join(root, "projects/beta/instructions"), { recursive: true });
  for (const address of ["art", "tech"]) {
    writeFileSync(join(root, `projects/beta/instructions/${address}.md`), `# ${address}\n`);
  }
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
});

it("reports a declared role whose instructions are also a project's", async () => {
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      projects: {
        alpha: { path: "." },
        beta: { defaultRole: "alpha", path: "projects/beta", roles: ["alpha", "tech"] },
      },
      schema: 4,
    })}\n`,
    "docs/roles/alpha.md": "# alpha\n",
    "docs/roles/tech.md": "# tech\n",
  });
  const checked = await check(root, "beta");
  const shared = join(root, "docs/roles/alpha.md");
  expect(checked.code).toBe(EXIT_INVALID);
  expect(byProject(checked.json)[0]).toEqual([
    {
      code: "instructions-name-conflict",
      message: `role beta/alpha and project alpha share the instructions ${shared}: give one its own instructionsRoot`,
      path: "../../docs/roles/alpha.md",
    },
  ]);
  // Project instructions are optional and never a finding.
  expect((await check(root, "alpha")).code).toBe(EXIT_OK);
});

it("reports work-file problems per project, by project ID or for all", async () => {
  const root = fixture({
    "projects/beta/docs/work/be-0001.md": work("be-0001", "shipped"),
    "docs/work/al-0001.md": work("al-0001", "shipped"),
  });
  const all = await check(root);
  expect(all).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(all.json.ok).toBe(false);
  expect(byProject(all.json)[0]).toContainEqual(
    expect.objectContaining({ code: "status-invalid", path: "docs/work/al-0001.md" }),
  );
  expect(byProject(all.json)[1]).toContainEqual(
    expect.objectContaining({ code: "status-invalid", path: "docs/work/be-0001.md" }),
  );
  const beta = await check(root, "beta");
  expect(beta).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(beta.json.projects.map(({ project }: { project: string }) => project)).toEqual(["beta"]);
});

it("refuses an unknown project", async () => {
  expect(await check(fixture(), "gamma")).toEqual({
    code: EXIT_REFUSED,
    err: '{"error":"project-unknown","reason":"gamma"}\n',
    json: null,
  });
});

it("reports a project other than the root that has its own coordination-kit.json", async () => {
  const own = `${JSON.stringify({ projects: { other: { path: "." } }, schema: 4 })}\n`;
  const root = fixture({
    "projects/beta/coordination-kit.json": own,
    "coordination-kit.json": `${JSON.stringify({
      projects: {
        alpha: { path: "." },
        beta: { path: "projects/beta" },
        gamma: { path: "nested/sub" },
      },
      schema: 4,
    })}\n`,
  });
  // gamma lives in a separate checkout whose top holds another root's configuration.
  const nested = join(root, "nested");
  mkdirSync(join(nested, "sub"), { recursive: true });
  writeFileSync(join(nested, "coordination-kit.json"), own);
  writeFileSync(join(nested, "sub", "README.md"), "# Sub\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: nested, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Fixture");

  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
  const conflict = (project: string, path: string) => ({
    code: "project-root-conflict",
    message: `project ${project} has its own coordination-kit.json; a project belongs to exactly one root`,
    path,
  });
  const found = (project: string) =>
    (result.json as Printed).problems
      .filter(({ code, subject }) => subject === project && code === "project-root-conflict")
      .map(withoutSubject);
  expect(found("alpha")).toEqual([]);
  expect(found("beta")).toEqual([conflict("beta", "coordination-kit.json")]);
  expect(found("gamma")).toEqual([conflict("gamma", "../coordination-kit.json")]);
});

it("reads the caller's linked worktree of a project's checkout and the primary checkout otherwise", async () => {
  const root = fixture();
  const worktree = join(mkdtempSync(join(tmpdir(), "ck-check-worktree-")), "wt");
  scratches.push(dirname(worktree));
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt", worktree], {
    cwd: root,
    stdio: "ignore",
  });
  writeFileSync(join(worktree, "docs/work/al-0003.md"), work("al-0003", "bogus"));
  const fromWorktree = await check(join(worktree, "docs"), "--root", root);
  expect(fromWorktree).toMatchObject({ code: EXIT_INVALID, json: { ok: false } });
  expect(fromWorktree.json.projects).toMatchObject([
    { project: "alpha", checkout: realpathSync(worktree), workItems: 3 },
    { project: "beta", checkout: realpathSync(worktree), workItems: 1 },
  ]);
  expect(fromWorktree.json.problems).toMatchObject([
    { code: "status-invalid", path: "docs/work/al-0003.md", subject: "alpha" },
  ]);
  const fromPrimary = await check(root);
  expect(fromPrimary).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  expect(fromPrimary.json.projects).toMatchObject([
    { project: "alpha", checkout: root, workItems: 2 },
    { project: "beta", checkout: root, workItems: 1 },
  ]);
});

it("checks the launch settings with every project, and a missing project directory once", async () => {
  const config = (launch?: object) =>
    JSON.stringify({
      projects: { alpha: { path: "." }, beta: { path: "projects/beta" }, gone: { path: "gone" } },
      ...(launch === undefined ? {} : { launch }),
      schema: 4,
    });
  const launch = { delivery: { notify: ["nobody"] } };
  const root = fixture({ "coordination-kit.json": config(launch) });
  const found = async (...args: string[]) =>
    ((await check(root, ...args)).json as Printed).problems.map(({ code }) => code);
  expect(await found()).toEqual(["project-unavailable", "notify-address-unknown", "kit-missing"]);
  expect(await found("alpha")).toEqual([]);
  writeFileSync(join(root, "coordination-kit.json"), config());
  expect(await found()).toEqual(["project-unavailable"]);
});
