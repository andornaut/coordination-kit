import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { makeFixture } from "../../core/testFixtures.ts";
import { auditArtifactPaths } from "./artifactInventory.ts";

function directory(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

function fixtureFile(path: string): string {
  writeFileSync(path, "synthetic artifact");
  return path;
}

it("reports immediate untracked entries once and protects related paths", () => {
  const { root } = makeFixture();
  const scratch = directory(join(root, "var", "transactions"));
  const nested = directory(join(scratch, "another-scan"));
  const recorded = directory(join(scratch, "recorded-directory"));
  fixtureFile(join(recorded, "child"));
  const ancestor = directory(join(scratch, "contains-record"));
  const protectedChild = fixtureFile(join(ancestor, "retained"));
  const recordedFile = fixtureFile(join(scratch, "recorded-file"));
  const first = fixtureFile(join(scratch, "b-first"));
  const second = fixtureFile(join(nested, "a-second"));
  const third = directory(join(scratch, "q-third"));
  fixtureFile(join(third, "unlisted"));

  expect(
    auditArtifactPaths(
      [nested, scratch, nested],
      [{ path: recorded }, { path: protectedChild }, { path: recordedFile }],
    ),
  ).toEqual({ orphans: [first, second, third].sort(), unavailable: [] });
  expect(auditArtifactPaths([recorded], [{ path: scratch }])).toEqual({
    orphans: [],
    unavailable: [],
  });
});

it("reports unavailable roots and aliases without opening their targets", () => {
  const { base } = makeFixture();
  const scratch = directory(join(base, "scratch"));
  const outside = directory(join(base, "outside"));
  fixtureFile(join(outside, "unlisted"));
  const rootAlias = join(base, "scratch-alias");
  const childAlias = join(scratch, "child-alias");
  const restrictedDir = directory(join(scratch, "private"));
  fixtureFile(join(restrictedDir, "unlisted"));
  symlinkSync(outside, childAlias);
  symlinkSync(scratch, rootAlias);
  const linked = fixtureFile(join(scratch, "hardlink"));
  linkSync(linked, join(outside, "same-inode"));
  const missing = join(base, "missing");
  const candidate = fixtureFile(join(scratch, "candidate"));

  expect(auditArtifactPaths([rootAlias, scratch, missing, "relative"], [])).toEqual({
    orphans: [candidate],
    unavailable: [
      { path: missing, reason: "missing" },
      { path: rootAlias, reason: "symlink" },
      { path: childAlias, reason: "symlink" },
      { path: linked, reason: "unsupported-entry" },
      { path: restrictedDir, reason: "restricted-path" },
      { path: "relative", reason: "invalid-path" },
    ].sort((left, right) => (left.path < right.path ? -1 : 1)),
  });
});

it("refuses checkout roots and parents while permitting explicit scoped state", () => {
  const { base, root } = makeFixture();
  const scratch = directory(join(root, ".coordination-kit", "transactions"));
  const candidate = fixtureFile(join(scratch, "evidence"));

  expect(auditArtifactPaths([scratch, root, base], [])).toEqual({
    orphans: [candidate],
    unavailable: [
      { path: base, reason: "checkout-parent" },
      { path: root, reason: "checkout" },
    ],
  });
});
