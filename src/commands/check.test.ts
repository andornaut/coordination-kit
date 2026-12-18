import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";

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
    "design: core",
    "---",
    "",
    "## Scope",
    "",
    "Fixture.",
    "",
  ].join("\n");
}

function design(ids: readonly string[]): string {
  return [
    "# Core",
    "",
    "See [the guide](../guide.md).",
    "",
    "## Work items",
    "",
    "| ID | Title | Link |",
    "| --- | --- | --- |",
    ...ids.map((id) => `| ${id} | Item ${id} | [${id}.md](../work/${id}.md) |`),
    "",
  ].join("\n");
}

/** Two apps sharing one checkout: alpha at the root and beta in a subdirectory. */
function fixture(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ck-check-"));
  scratches.push(root);
  const all: Record<string, string> = {
    "apps/beta/docs/design/core.md": design(["be-0001"]),
    "apps/beta/docs/guide.md": "# Guide\n",
    "apps/beta/docs/work/be-0001.md": work("be-0001", "approved"),
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" } },
      schema: 2,
    })}\n`,
    "docs/design/core.md": design(["al-0001", "al-0002"]),
    "docs/guide.md": "# Guide\n",
    "docs/work/al-0001.md": work("al-0001", "approved"),
    "docs/work/al-0002.md": `${work("al-0002", "done")}See [gone](../gone.md).\n`,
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
  return root;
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
    ["check", ...args],
  );
  return { code, err, json: out === "" ? null : JSON.parse(out) };
}

it("checks every app in a shared checkout and skips links in finished work files", async () => {
  const root = fixture();
  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_OK, err: "" });
  expect(result.json).toMatchObject({
    apps: [
      { app: "alpha", dirty: false, findings: [], ok: true, path: root, workItems: 2 },
      { app: "beta", findings: [], ok: true, path: join(root, "apps/beta"), workItems: 1 },
    ],
    notes: [],
    ok: true,
    schema: 1,
  });
  expect(result.json.apps[0].revision).toMatch(/^[0-9a-f]{40}$/);
});

it("notes the deprecated coordinator key without failing", async () => {
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" } },
      coordinator: "beta",
      schema: 2,
    })}\n`,
  });
  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_OK, err: "" });
  expect(result.json.ok).toBe(true);
  expect(result.json.notes).toEqual([
    {
      code: "config-deprecated",
      message: expect.stringMatching(/^coordinator .*removed in Coordination Kit 21/) as string,
      path: "coordination-kit.json",
      pointer: "/coordinator",
    },
  ]);
});

it("notes the deprecated integration object without failing", async () => {
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" } },
      integration: { requiredChecks: ["test"] },
      schema: 2,
    })}\n`,
  });
  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  expect(result.json.notes).toEqual([
    {
      code: "config-deprecated",
      message: expect.stringMatching(
        /^integration .*removed in Coordination Kit 21: move requiredChecks to the top level/,
      ) as string,
      path: "coordination-kit.json",
      pointer: "/integration",
    },
  ]);
});

it("notes each reviewer's string model without failing", async () => {
  const reviewer = { name: "correctness", skill: "SKILL.md" };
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
      schema: 2,
    })}\n`,
  });
  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  expect(result.json.notes).toEqual([
    {
      code: "config-deprecated",
      message: expect.stringMatching(
        /^review\/0\/reviewers\/1\/model runs with Codex from either harness and is removed in Coordination Kit 21/,
      ) as string,
      path: "coordination-kit.json",
      pointer: "/review/0/reviewers/1/model",
    },
  ]);
});

it("notes the deprecated defaultBranch override without failing", async () => {
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" } },
      defaultBranch: "main",
      schema: 2,
    })}\n`,
  });
  const result = await check(root);
  expect(result).toMatchObject({ code: EXIT_OK, json: { ok: true } });
  expect(result.json.notes).toEqual([
    {
      code: "config-deprecated",
      message: expect.stringMatching(
        /^defaultBranch overrides .*removed in Coordination Kit 21: run git remote set-head/,
      ) as string,
      path: "coordination-kit.json",
      pointer: "/defaultBranch",
    },
  ]);
});

it("reports a remote without a HEAD ref until set-head names the default branch", async () => {
  const root = fixture();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("remote", "add", "origin", join(root, "unused-remote"));
  const unresolved = await check(root);
  expect(unresolved).toMatchObject({ code: EXIT_INVALID, json: { ok: false } });
  const finding = {
    code: "branch-unresolved",
    message: expect.stringContaining("run git remote set-head origin --auto") as string,
    path: ".",
  };
  expect(unresolved.json.apps.map(({ findings }: { findings: unknown[] }) => findings)).toEqual([
    [finding],
    [finding],
  ]);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("remote", "set-head", "origin", "main");
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
});

it("reports a detached primary checkout without a remote", async () => {
  const root = fixture();
  execFileSync("git", ["checkout", "-q", "--detach"], { cwd: root, stdio: "ignore" });
  const result = await check(root, "alpha");
  expect(result).toMatchObject({ code: EXIT_INVALID });
  expect(result.json.apps[0].findings).toEqual([
    {
      code: "branch-unresolved",
      message: expect.stringContaining("check out the default branch") as string,
      path: ".",
    },
  ]);
});

it("reports each declared role without a brief root or its brief file", async () => {
  const config = (briefRoots: { top?: string; beta?: string } = {}) =>
    `${JSON.stringify({
      apps: {
        alpha: { path: "." },
        beta: {
          defaultRole: "art",
          path: "apps/beta",
          roles: ["art", "tech"],
          ...(briefRoots.beta === undefined ? {} : { briefRoot: briefRoots.beta }),
        },
      },
      ...(briefRoots.top === undefined ? {} : { briefRoot: briefRoots.top }),
      schema: 2,
    })}\n`;
  const root = fixture({ "coordination-kit.json": config() });
  const briefs = (json: { apps: { findings: { code: string; path: string }[] }[] }) =>
    json.apps.map(({ findings }) => findings.filter(({ code }) => code.startsWith("brief-")));

  // Neither root is set: each declared role is a finding; the single-role app needs no brief.
  const unset = await check(root);
  expect(unset).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(briefs(unset.json)).toEqual([
    [],
    ["art", "tech"].map((role) => ({
      code: "brief-root-missing",
      message: `role beta/${role} has no brief: set briefRoot on app beta or at the top level`,
      path: "../../coordination-kit.json",
    })),
  ]);
  expect((await check(root, "alpha")).code).toBe(EXIT_OK);

  // The top-level root is the fallback; the file must exist in it.
  writeFileSync(join(root, "coordination-kit.json"), config({ top: "docs/roles" }));
  mkdirSync(join(root, "docs/roles"), { recursive: true });
  writeFileSync(join(root, "docs/roles/art.md"), "# art\n");
  const missing = await check(root);
  expect(missing.code).toBe(EXIT_INVALID);
  expect(briefs(missing.json)).toEqual([
    [],
    [
      {
        code: "brief-missing",
        message: `role beta/tech has no brief: create ${join(root, "docs/roles/tech.md")}`,
        path: "../../docs/roles/tech.md",
      },
    ],
  ]);
  writeFileSync(join(root, "docs/roles/tech.md"), "# tech\n");
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });

  // The app's own root overrides the top-level one.
  writeFileSync(
    join(root, "coordination-kit.json"),
    config({ beta: "apps/beta/briefs", top: "docs/roles" }),
  );
  const own = await check(root);
  expect(own.code).toBe(EXIT_INVALID);
  expect(briefs(own.json)[1]!.map(({ path }) => path)).toEqual(["briefs/art.md", "briefs/tech.md"]);
  mkdirSync(join(root, "apps/beta/briefs"), { recursive: true });
  for (const role of ["art", "tech"]) {
    writeFileSync(join(root, `apps/beta/briefs/${role}.md`), `# ${role}\n`);
  }
  expect(await check(root)).toMatchObject({ code: EXIT_OK, json: { ok: true } });
});

it("reports a declared role whose brief is also an app's brief", async () => {
  const root = fixture({
    "coordination-kit.json": `${JSON.stringify({
      apps: {
        alpha: { path: "." },
        beta: { defaultRole: "alpha", path: "apps/beta", roles: ["alpha", "tech"] },
      },
      briefRoot: "docs/roles",
      schema: 2,
    })}\n`,
    "docs/roles/alpha.md": "# alpha\n",
    "docs/roles/tech.md": "# tech\n",
  });
  const checked = await check(root, "beta");
  const shared = join(root, "docs/roles/alpha.md");
  expect(checked.code).toBe(EXIT_INVALID);
  expect(checked.json.apps[0].findings).toEqual([
    {
      code: "brief-name-conflict",
      message: `role beta/alpha and app alpha share the brief ${shared}: give one its own briefRoot`,
      path: "../../docs/roles/alpha.md",
    },
  ]);
  // An app brief is optional and never a finding.
  expect((await check(root, "alpha")).code).toBe(EXIT_OK);
});

it("reports work-file and documentation findings per app, by app ID or for all", async () => {
  const root = fixture({
    "apps/beta/docs/guide.md": "# Guide\n\nSee [missing](missing.md).\n",
    "docs/work/al-0001.md": work("al-0001", "shipped"),
  });
  const all = await check(root);
  expect(all).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(all.json.ok).toBe(false);
  expect(all.json.apps[0].findings).toContainEqual(
    expect.objectContaining({ code: "status-invalid", path: "docs/work/al-0001.md" }),
  );
  expect(all.json.apps[1].findings).toContainEqual(
    expect.objectContaining({ line: 3, path: "docs/guide.md" }),
  );
  const beta = await check(root, "beta");
  expect(beta).toMatchObject({ code: EXIT_INVALID, err: "" });
  expect(beta.json.apps.map(({ app }: { app: string }) => app)).toEqual(["beta"]);
});

it("refuses an unknown app and every removed option", async () => {
  const root = fixture();
  expect(await check(root, "gamma")).toEqual({
    code: EXIT_REFUSED,
    err: '{"error":"app-unknown"}\n',
    json: null,
  });
  const removed = [["--decisions"], ["--area", "core"], ["--game", "alpha"], ["a", "b"]];
  const results = await Promise.all(removed.map((args) => check(root, ...args)));
  expect(results.map(({ code }) => code)).toEqual(removed.map(() => EXIT_USAGE));
});

it("reports an app other than the root that has its own coordination-kit.json", async () => {
  const own = `${JSON.stringify({ apps: { other: { path: "." } }, schema: 2 })}\n`;
  const root = fixture({
    "apps/beta/coordination-kit.json": own,
    "coordination-kit.json": `${JSON.stringify({
      apps: { alpha: { path: "." }, beta: { path: "apps/beta" }, gamma: { path: "nested/sub" } },
      schema: 2,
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
    result.json.apps
      .find((entry: { app: string }) => entry.app === app)
      .findings.filter(({ code }: { code: string }) => code === "app-root-conflict");
  expect(found("alpha")).toEqual([]);
  expect(found("beta")).toEqual([conflict("beta", "coordination-kit.json")]);
  expect(found("gamma")).toEqual([conflict("gamma", "../coordination-kit.json")]);
});
