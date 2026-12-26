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

/** Two apps sharing one checkout: alpha at the root and beta in a subdirectory. */
function fixture(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ck-check-"));
  scratches.push(root);
  const all: Record<string, string> = {
    "apps/beta/docs/work/be-0001.md": work("be-0001", "approved"),
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" } },
      schema: 3,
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
  readonly apps: { readonly app: string }[];
  readonly problems: { readonly subject: string; readonly code: string; readonly path: string }[];
}

function withoutSubject(problem: object) {
  return Object.fromEntries(Object.entries(problem).filter(([key]) => key !== "subject"));
}

/** Each checked app's problems, in app order, without the `subject` that names the app. */
function byApp(json: Printed) {
  return json.apps.map(({ app }) =>
    json.problems.filter(({ subject }) => subject === app).map(withoutSubject),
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

it("checks every app in a shared checkout", async () => {
  const root = fixture();
  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_OK, err: "" });
  expect(result.json).toMatchObject({
    apps: [
      { app: "alpha", path: root, workItems: 2 },
      { app: "beta", path: join(root, "apps/beta"), workItems: 1 },
    ],
    ok: true,
    problems: [],
    schema: 1,
    warnings: [],
  });
  expect(Object.keys(result.json)[0]).toBe("schema");
  // Named apps are checked once each, in the order given.
  expect((await check(root, "beta", "alpha", "beta")).json).toMatchObject({
    apps: [{ app: "beta" }, { app: "alpha" }],
    ok: true,
  });
});

it("refuses a reviewer's string model as config-invalid", async () => {
  const reviewer = { name: "correctness", instructions: "REVIEW.md" };
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" } },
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
      schema: 3,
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
  expect(byApp(unresolved.json)).toEqual([[finding], [finding]]);
  git("remote", "set-head", "origin", "main");
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
});

it("reports a checkout with several remotes without their URLs, and warns of one without any", async () => {
  const root = fixture();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("remote", "add", "upstream", "https://example.test/secret-path.git");
  const several = await check(root, "alpha");
  expect(several).toMatchObject({ code: EXIT_INVALID });
  expect(byApp(several.json)[0]).toEqual([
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

it("reports each declared crew without its instructions file in its instructions root", async () => {
  const config = (roots: { top?: string; beta?: string } = {}) =>
    `${JSON.stringify({
      apps: {
        alpha: { path: "." },
        beta: {
          defaultCrew: "art",
          path: "apps/beta",
          crews: ["art", "tech"],
          ...(roots.beta === undefined ? {} : { instructionsRoot: roots.beta }),
        },
      },
      ...(roots.top === undefined ? {} : { instructionsRoot: roots.top }),
      schema: 3,
    })}\n`;
  const root = fixture({ "coordination-kit.json": config() });
  const instructions = (json: Printed) =>
    byApp(json).map((problems) => problems.filter(({ code }) => code.startsWith("instructions-")));

  // Without either key the root is docs/crews: each declared crew without its file is a finding,
  // even when the directory is missing; the single-crew app needs none.
  const unset = await check(root);
  expect(unset).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(instructions(unset.json)).toEqual([
    [],
    ["art", "tech"].map((crew) => ({
      code: "instructions-missing",
      message: `crew beta/${crew} has no instructions: create ${join(root, `docs/crews/${crew}.md`)}`,
      path: `../../docs/crews/${crew}.md`,
    })),
  ]);
  expect((await check(root, "alpha")).code).toBe(EXIT_OK);
  mkdirSync(join(root, "docs/crews"), { recursive: true });
  writeFileSync(join(root, "docs/crews/art.md"), "# art\n");
  expect(instructions((await check(root)).json)[1]!.map(({ path }) => path)).toEqual([
    "../../docs/crews/tech.md",
  ]);

  // A configured top-level root replaces the default; the file must exist in it.
  writeFileSync(join(root, "coordination-kit.json"), config({ top: "shared/crews" }));
  mkdirSync(join(root, "shared/crews"), { recursive: true });
  writeFileSync(join(root, "shared/crews/art.md"), "# art\n");
  const missing = await check(root);
  expect(missing.code).toBe(EXIT_INVALID);
  expect(instructions(missing.json)).toEqual([
    [],
    [
      {
        code: "instructions-missing",
        message: `crew beta/tech has no instructions: create ${join(root, "shared/crews/tech.md")}`,
        path: "../../shared/crews/tech.md",
      },
    ],
  ]);
  writeFileSync(join(root, "shared/crews/tech.md"), "# tech\n");
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });

  // The app's own root overrides the top-level one.
  writeFileSync(
    join(root, "coordination-kit.json"),
    config({ beta: "apps/beta/instructions", top: "shared/crews" }),
  );
  const own = await check(root);
  expect(own.code).toBe(EXIT_INVALID);
  expect(instructions(own.json)[1]!.map(({ path }) => path)).toEqual([
    "instructions/art.md",
    "instructions/tech.md",
  ]);
  mkdirSync(join(root, "apps/beta/instructions"), { recursive: true });
  for (const crew of ["art", "tech"]) {
    writeFileSync(join(root, `apps/beta/instructions/${crew}.md`), `# ${crew}\n`);
  }
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
});

it("reports a declared crew whose instructions are also an app's", async () => {
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      apps: {
        alpha: { path: "." },
        beta: { defaultCrew: "alpha", path: "apps/beta", crews: ["alpha", "tech"] },
      },
      schema: 3,
    })}\n`,
    "docs/crews/alpha.md": "# alpha\n",
    "docs/crews/tech.md": "# tech\n",
  });
  const checked = await check(root, "beta");
  const shared = join(root, "docs/crews/alpha.md");
  expect(checked.code).toBe(EXIT_INVALID);
  expect(byApp(checked.json)[0]).toEqual([
    {
      code: "instructions-name-conflict",
      message: `crew beta/alpha and app alpha share the instructions ${shared}: give one its own instructionsRoot`,
      path: "../../docs/crews/alpha.md",
    },
  ]);
  // App instructions are optional and never a finding.
  expect((await check(root, "alpha")).code).toBe(EXIT_OK);
});

it("reports work-file problems per app, by app ID or for all", async () => {
  const root = fixture({
    "apps/beta/docs/work/be-0001.md": work("be-0001", "shipped"),
    "docs/work/al-0001.md": work("al-0001", "shipped"),
  });
  const all = await check(root);
  expect(all).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(all.json.ok).toBe(false);
  expect(byApp(all.json)[0]).toContainEqual(
    expect.objectContaining({ code: "status-invalid", path: "docs/work/al-0001.md" }),
  );
  expect(byApp(all.json)[1]).toContainEqual(
    expect.objectContaining({ code: "status-invalid", path: "docs/work/be-0001.md" }),
  );
  const beta = await check(root, "beta");
  expect(beta).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(beta.json.apps.map(({ app }: { app: string }) => app)).toEqual(["beta"]);
});

it("refuses an unknown app", async () => {
  expect(await check(fixture(), "gamma")).toEqual({
    code: EXIT_REFUSED,
    err: '{"error":"app-unknown","reason":"gamma"}\n',
    json: null,
  });
});

it("reports an app other than the root that has its own coordination-kit.json", async () => {
  const own = `${JSON.stringify({ apps: { other: { path: "." } }, schema: 3 })}\n`;
  const root = fixture({
    "apps/beta/coordination-kit.json": own,
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" }, gamma: { path: "nested/sub" } },
      schema: 3,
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
  const conflict = (app: string, path: string) => ({
    code: "app-root-conflict",
    message: `app ${app} has its own coordination-kit.json; an app belongs to exactly one root`,
    path,
  });
  const found = (app: string) =>
    (result.json as Printed).problems
      .filter(({ code, subject }) => subject === app && code === "app-root-conflict")
      .map(withoutSubject);
  expect(found("alpha")).toEqual([]);
  expect(found("beta")).toEqual([conflict("beta", "coordination-kit.json")]);
  expect(found("gamma")).toEqual([conflict("gamma", "../coordination-kit.json")]);
});

it("reads the caller's linked worktree of an app's checkout and the primary checkout otherwise", async () => {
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
  expect(fromWorktree.json.apps).toMatchObject([
    { app: "alpha", checkout: realpathSync(worktree), workItems: 3 },
    { app: "beta", checkout: realpathSync(worktree), workItems: 1 },
  ]);
  expect(fromWorktree.json.problems).toMatchObject([
    { code: "status-invalid", path: "docs/work/al-0003.md", subject: "alpha" },
  ]);
  const fromPrimary = await check(root);
  expect(fromPrimary).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  expect(fromPrimary.json.apps).toMatchObject([
    { app: "alpha", checkout: root, workItems: 2 },
    { app: "beta", checkout: root, workItems: 1 },
  ]);
});

it("checks the launch settings with every app, and a missing app directory once", async () => {
  const config = (launch?: object) =>
    JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" }, gone: { path: "gone" } },
      ...(launch === undefined ? {} : { launch }),
      schema: 3,
    });
  const launch = { delivery: { notify: ["nobody"] } };
  const root = fixture({ "coordination-kit.json": config(launch) });
  const found = async (...args: string[]) =>
    ((await check(root, ...args)).json as Printed).problems.map(({ code }) => code);
  expect(await found()).toEqual(["app-unavailable", "notify-address-unknown", "kit-missing"]);
  expect(await found("alpha")).toEqual([]);
  writeFileSync(join(root, "coordination-kit.json"), config());
  expect(await found()).toEqual(["app-unavailable"]);
});
