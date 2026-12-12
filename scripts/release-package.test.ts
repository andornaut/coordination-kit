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

import { describe, expect, it } from "vitest";

import { packagedDocs } from "./docs-check.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helper = join(root, "scripts/release-package.mjs");
const fixtureCommit = `${"1".repeat(40)}\n`;

function fixture(missingGuide?: string) {
  const base = mkdtempSync(join(tmpdir(), "release-package-"));
  const source = join(base, "source");
  const output = join(base, "output");
  const staging = join(base, "staging");
  mkdirSync(source);
  mkdirSync(output);
  for (const path of ["VERSION", "package.json", "README.md", "LICENSE", "dist", "skills"]) {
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
  it("ships the README-linked guides and public API from the real staging and npm pack helper", () => {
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
    expect(readme).toMatch(/\]\((?:\.\/)?docs\/reference\/store\.md(?:#[^)]*)?\)/u);
    for (const doc of packagedDocs(root)) {
      expect(readFileSync(join(pkg, doc))).toEqual(readFileSync(join(root, doc)));
    }
    expect(existsSync(join(pkg, "docs", "work"))).toBe(false);
    expect(existsSync(join(pkg, "docs", "design", "simplification.md"))).toBe(false);
    expect(readFileSync(join(pkg, "SOURCE_COMMIT"), "utf8")).toBe(fixtureCommit);
    execFileSync("sha256sum", ["--check", "SHA256SUMS"], { cwd: test.output, stdio: "pipe" });
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      const store = await import('@andornaut/coordination-kit/build/store');
      const review = await import('@andornaut/coordination-kit/build/review');
      if (!['Store', 'storeRetire', 'closeRequest'].every(name => typeof store[name] === 'function')) process.exit(1);
      if (typeof review.deliverReview !== 'function') process.exit(1);
    `,
      ],
      { cwd: pkg, stdio: "pipe" },
    );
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
