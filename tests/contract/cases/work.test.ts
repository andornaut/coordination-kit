// Work items of two apps sharing one Git checkout.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "vitest";

import { execute, impl } from "../lib/adapter.ts";
import { contract, suite, workspaces } from "../lib/cases.ts";

function work(id: string): string {
  return `---\nid: ${id}\ntitle: Item ${id}\nstatus: approved\ndesign: core\n---\n\n## Scope\n\nFixture.\n`;
}

function design(id: string): string {
  return [
    "# Core",
    "",
    "## Work items",
    "",
    "| ID | Title | Link |",
    "| --- | --- | --- |",
    `| ${id} | Item ${id} | [${id}.md](../work/${id}.md) |`,
    "",
  ].join("\n");
}

suite("work", () => {
  const workspace = workspaces();

  contract(
    "two apps in one checkout keep their own work files, journal branches and checks",
    async () => {
      const ws = workspace();
      const repo = join(ws.root, "mono");
      const beta = join(repo, "apps", "beta");
      const origin = join(ws.root, "origin.git");
      const files: Record<string, string> = {
        "apps/beta/docs/design/core.md": design("be-0001"),
        "apps/beta/docs/work/be-0001.md": work("be-0001"),
        "coordination-kit.json": `${JSON.stringify({
          apps: { alpha: { path: "." }, beta: { path: "apps/beta" } },
          schema: 2,
        })}\n`,
        "docs/design/core.md": design("al-0001"),
        "docs/work/al-0001.md": work("al-0001"),
        ".gitignore": "/.coordination-kit/\n/.worktrees/\n",
      };
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), text);
      }
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
      git(ws.root, "init", "-q", "--bare", "-b", "main", origin);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.name", "Fixture");
      git(repo, "config", "user.email", "fixture@example.invalid");
      git(repo, "remote", "add", "origin", origin);
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", "Fixture");
      git(repo, "push", "-q", "origin", "main");
      // The remote's HEAD ref names each app's default branch.
      git(repo, "remote", "set-head", "origin", "main");
      // A registry with no sessions: every caller here is the operator.
      mkdirSync(join(repo, ".coordination-kit"));
      writeFileSync(
        join(repo, ".coordination-kit", "registry.json"),
        `${JSON.stringify({
          harness: "claude",
          host: { nativeProjectId: "fixture-project", root: "." },
          operations: {},
          revision: 1,
          roles: {},
          schema: 1,
          transfers: [],
          updatedAt: "2026-11-04T03:00:00Z",
        })}\n`,
      );

      const cli = impl.command(ws, ["role", "check"]).argv[1]!;
      // Work commands read Git history, so they run with the real Git, not the fakes.
      const env = {
        ...ws.baseEnv(),
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      };
      const run = async (cwd: string, ...argv: string[]) => {
        const result = await execute({ argv: [process.execPath, cli, ...argv], cwd, env });
        return { ...result, json: result.code === 0 ? JSON.parse(result.stdout) : null };
      };

      const listed = await run(beta, "--root", repo, "work", "list");
      expect(listed.code, listed.stderr).toBe(0);
      expect(
        listed.json.items.map(({ app, id }: { app: string; id: string }) => `${app}:${id}`),
      ).toEqual(["alpha:al-0001", "beta:be-0001"]);

      // The working directory selects the app of a bare ID.
      expect((await run(beta, "--root", repo, "work", "start", "al-0001")).stderr).toBe(
        '{"error":"work-file-missing"}\n',
      );
      expect((await run(beta, "--root", repo, "work", "start", "be-0001")).code).toBe(0);
      expect((await run(beta, "--root", repo, "work", "start", "alpha:al-0001")).code).toBe(0);
      const shown = await run(repo, "work", "show", "beta:be-0001");
      expect(shown.json).toMatchObject({ app: "beta", id: "be-0001", kind: "file" });

      expect((await run(beta, "--root", repo, "work", "sync")).code).toBe(0);
      expect((await run(repo, "work", "sync")).code).toBe(0);
      expect(
        git(origin, "for-each-ref", "--format=%(refname)", "refs/heads/coordination-kit-work*"),
      ).toBe("refs/heads/coordination-kit-work\nrefs/heads/coordination-kit-work-beta");

      const checked = await run(repo, "check");
      expect(checked.code, checked.stderr).toBe(0);
      expect(checked.json.apps.map(({ app }: { app: string }) => app)).toEqual(["alpha", "beta"]);
    },
  );
});
