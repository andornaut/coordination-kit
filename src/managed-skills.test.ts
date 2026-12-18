import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { test, type TestContext } from "vitest";

import {
  BUNDLED_SKILLS,
  MANAGED_SKILLS,
  startSkillSync,
  syncManagedSkills,
} from "./managed-skills.ts";

const SKILLS = ".agents/skills";
const HANDOFF = `${SKILLS}/workspace-handoff`;

function put(path: string, bytes: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function fixture(t: TestContext) {
  const scratch = mkdtempSync(join(tmpdir(), "managed-skills-"));
  t.onTestFinished(() => rmSync(scratch, { recursive: true }));
  const root = join(scratch, "workspace");
  mkdirSync(root);
  return { root, scratch };
}

/** A package whose bundled skills are `files`, keyed by skill name; returns its skills folder. */
function bundle(scratch: string, files: Record<string, Record<string, string>>): string {
  const folder = join(scratch, "package", "skills");
  rmSync(folder, { force: true, recursive: true });
  for (const name of MANAGED_SKILLS) {
    for (const [file, bytes] of Object.entries(files[name] ?? { "SKILL.md": `${name}\n` })) {
      put(join(folder, name, file), bytes);
    }
  }
  return folder;
}

test("a fresh sync creates .agents/skills and copies each managed skill", (t) => {
  const { root } = fixture(t);
  assert.deepEqual(syncManagedSkills(BUNDLED_SKILLS, root), {
    removed: [],
    updated: [...MANAGED_SKILLS],
  });
  assert.deepEqual(
    readFileSync(join(root, HANDOFF, "SKILL.md")),
    readFileSync(join(BUNDLED_SKILLS, "workspace-handoff/SKILL.md")),
  );
  assert.equal(existsSync(join(root, ".claude")), false);
  assert.deepEqual(syncManagedSkills(BUNDLED_SKILLS, root), { removed: [], updated: [] });
});

test("a sync into an existing .agents/skills keeps the other skills", (t) => {
  const { root } = fixture(t);
  put(join(root, SKILLS, "coordination-session", "SKILL.md"), "kept\n");
  assert.deepEqual(syncManagedSkills(BUNDLED_SKILLS, root).updated, [...MANAGED_SKILLS]);
  assert.deepEqual(readdirSync(join(root, SKILLS)).sort(), [
    "coordination-session",
    ...MANAGED_SKILLS,
  ]);
  assert.equal(readFileSync(join(root, SKILLS, "coordination-session/SKILL.md"), "utf8"), "kept\n");
});

test("an update overwrites local edits and drops files the package no longer bundles", (t) => {
  const { root, scratch } = fixture(t);
  const folder = join(root, HANDOFF);
  syncManagedSkills(
    bundle(scratch, { "workspace-handoff": { "SKILL.md": "v1\n", "reference.md": "detail\n" } }),
    root,
  );
  assert.equal(readFileSync(join(folder, "reference.md"), "utf8"), "detail\n");
  writeFileSync(join(folder, "SKILL.md"), "local edit\n");
  writeFileSync(join(folder, "notes.md"), "stray\n");
  const upgraded = bundle(scratch, { "workspace-handoff": { "SKILL.md": "v2\n" } });
  assert.deepEqual(syncManagedSkills(upgraded, root), {
    removed: [],
    updated: ["workspace-handoff"],
  });
  assert.equal(readFileSync(join(folder, "SKILL.md"), "utf8"), "v2\n");
  assert.deepEqual(readdirSync(folder), ["SKILL.md"]);
});

test("a failed write or a missing root is an install failure", (t) => {
  const { root, scratch } = fixture(t);
  writeFileSync(join(root, ".agents"), "not a folder\n");
  const failed = startSkillSync(BUNDLED_SKILLS, root);
  assert.equal(failed.skillSync, null);
  assert.equal(failed.problem?.code, "skills-install-failed");
  assert.equal(
    startSkillSync(BUNDLED_SKILLS, join(scratch, "missing")).problem?.code,
    "skills-install-failed",
  );
  assert.equal(existsSync(join(scratch, "missing")), false);
});
