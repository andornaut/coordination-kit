import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { systemGit } from "../core/git.ts";
import { auditDocs } from "./docsAudit.ts";

const scratch: string[] = [];
const git = systemGit(process.env);
const markdown = (lines: readonly string[]) => `${lines.join("\n")}\n`;

afterEach(() => {
  for (const path of scratch.splice(0)) {
    rmSync(path, { force: true, recursive: true });
  }
});

function run(root: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function put(root: string, path: string, body: string): void {
  mkdirSync(join(root, dirname(path)), { recursive: true });
  writeFileSync(join(root, path), body);
}

function fixture(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), "docs-audit-fixture-"));
  scratch.push(root);
  run(root, "init", "-b", "main");
  for (const [path, body] of Object.entries(files)) {
    put(root, path, body);
  }
  commit(root);
  return root;
}

function commit(root: string): void {
  run(root, "add", ".");
  run(root, "commit", "-m", "Fixture documents");
}

describe("committed documentation audit", () => {
  it("resolves tracked Markdown, heading fragments and explicit anchors across nested topics", () => {
    const root = fixture({
      "README.md": "# Project\n",
      "docs/design/gameplay.md": markdown([
        "# Gameplay",
        "",
        "[standard](gameplay/controls.md#charge--release)",
        "[repeat](gameplay/controls.md#charge--release-1)",
        "[setext](gameplay/controls.md#hold-the-line)",
        "[explicit](gameplay/controls.md#exact-check)",
        "[general](/docs/Guide%20Notes.md#setup)",
        "[guide][guide-ref]",
        "[guide-ref]: <../Guide Notes.md#setup>",
        "[tracked directory](gameplay/)",
        "[external](https://github.com/andornaut/example/blob/1111111/no-check.md#missing)",
        "",
        "~~~markdown",
        "[ignored](not-present.md)",
        "~~~",
        "",
        "<!-- [ignored](not-present.md) -->",
      ]),
      "docs/design/gameplay/controls.md": markdown([
        "# Charge & Release",
        "# Charge & Release",
        "Hold the Line",
        "-------------",
        '<a id="exact-check"></a>',
      ]),
      "docs/Guide Notes.md": "# Setup\n",
      "docs/gameplay.md": "# Gameplay user guide\n",
    });

    expect(auditDocs(git, root)).toEqual({
      dirty: false,
      findings: [],
      head: run(root, "rev-parse", "HEAD"),
    });
  });

  it("reports a fragment that names no heading or explicit anchor", () => {
    const root = fixture({
      "docs/play.md": markdown(["# Play", "[here](#play)", "[broken fragment](#not-a-heading)"]),
    });
    expect(auditDocs(git, root).findings).toEqual([
      {
        code: "broken-anchor",
        line: 3,
        message: "local Markdown fragment does not resolve at HEAD",
        path: "docs/play.md",
      },
    ]);
  });

  it("leaves untracked, sensitive and symlink contents unread and rejects an escaping target", () => {
    const root = fixture({
      "README.md": markdown([
        "[untracked](untracked.md)",
        "[out-of-tree](../somewhere.md)",
        "[symbolic](redirect.md#wrong)",
        "[private](secrets/local.md)",
      ]),
      "secrets/local.md": "# Local\n",
    });
    symlinkSync("../outside.md", join(root, "redirect.md"));
    commit(root);
    put(root, "untracked.md", "# Untracked\n");
    const readmeOid = run(root, "rev-parse", "HEAD:README.md");
    const audit = auditDocs((cwd, args) => {
      if (args.includes("cat-file")) {
        expect(args.at(-1)).toBe(readmeOid);
      }
      return git(cwd, args);
    }, root);
    expect(audit.findings.map(({ code, line }) => [code, line])).toEqual([
      ["broken-link", 1],
      ["broken-link", 2],
      ["broken-link", 3],
      ["broken-link", 4],
    ]);
  });

  it("rejects a wrong checkout root and reads HEAD when dirty", () => {
    const root = fixture({ "docs/how-to.md": "# How to\n" });
    expect(() => auditDocs(git, join(root, "docs"))).toThrow(/Git checkout root/);
    const head = auditDocs(git, root);
    put(root, "docs/how-to.md", "# Edited [gone](gone.md)\n");
    expect(auditDocs(git, root)).toEqual({ ...head, dirty: true });
  });
});
