import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { packagedDocs } from "./docs-check.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helper = join(root, "scripts/release-package.mjs");
const fixtureCommit = `${"1".repeat(40)}\n`;

function fixture(missingGuide?: string) {
  const base = mkdtempSync(join(tmpdir(), "release-package-"));
  onTestFinished(() => rmSync(base, { force: true, recursive: true }));
  const source = join(base, "source");
  const output = join(base, "output");
  const staging = join(base, "staging");
  mkdirSync(source);
  mkdirSync(output);
  for (const path of ["VERSION", "package.json", "README.md", "LICENSE", "dist", "extensions"]) {
    cpSync(join(root, path), join(source, path), { recursive: true });
  }
  writeFileSync(join(source, "SOURCE_COMMIT"), fixtureCommit);
  cpSync(join(root, "docs"), join(source, "docs"), { recursive: true });
  if (missingGuide !== undefined) {
    rmSync(join(source, missingGuide));
  }
  return {
    base,
    output,
    source,
    staging,
    version: readFileSync(join(source, "VERSION"), "utf8").trim(),
  };
}

describe("actual release package", () => {
  it("ships the README-linked guides and the CLI from the real staging and npm pack helper", () => {
    const test = fixture();
    execFileSync(process.execPath, [helper, test.staging, test.output], {
      cwd: test.source,
      stdio: "pipe",
    });
    const archive = join(test.output, `coordination-kit-${test.version}.tgz`);
    const extracted = join(test.base, "extracted");
    mkdirSync(extracted);
    execFileSync("tar", ["-xzf", archive, "-C", extracted]);
    const pkg = join(extracted, "package");
    const readme = readFileSync(join(pkg, "README.md"), "utf8");
    expect(readme).toMatch(/\]\((?:\.\/)?docs\/guides\/getting-started\.md(?:#[^)]*)?\)/u);
    for (const doc of packagedDocs(root)) {
      expect(readFileSync(join(pkg, doc))).toEqual(readFileSync(join(root, doc)));
    }
    expect(existsSync(join(pkg, "docs", "work"))).toBe(false);
    expect(existsSync(join(pkg, "docs", "design", "simplification.md"))).toBe(false);
    expect(readFileSync(join(pkg, "SOURCE_COMMIT"), "utf8")).toBe(fixtureCommit);
    execFileSync("sha256sum", ["--check", "SHA256SUMS"], { cwd: test.output, stdio: "pipe" });
    // Not in this checkout: as a workspace it hands the command to its own copy of the kit.
    const outside = { cwd: extracted, encoding: "utf8" } as const;
    expect(execFileSync(process.execPath, [join(pkg, "dist/cli.js"), "--version"], outside)).toBe(
      `${test.version}\n`,
    );
    const { coordinationKitInterface } = JSON.parse(
      readFileSync(join(pkg, "package.json"), "utf8"),
    ) as { coordinationKitInterface: number };
    expect(
      JSON.parse(
        execFileSync(
          process.execPath,
          [join(pkg, "dist/cli.js"), "--version", "--format", "json"],
          outside,
        ),
      ),
    ).toMatchObject({ interface: coordinationKitInterface });
  });

  it("refuses a missing required guide before emitting any release artifact", () => {
    const test = fixture("docs/reference/commands.md");
    const result = spawnSync(process.execPath, [helper, test.staging, test.output], {
      cwd: test.source,
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("docs/reference/commands.md");
    expect(existsSync(join(test.output, `coordination-kit-${test.version}.tgz`))).toBe(false);
    expect(readdirSync(test.output)).toEqual([]);
  });
});
