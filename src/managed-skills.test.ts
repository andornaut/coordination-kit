import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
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
const CLAUDE_SKILLS = ".claude/skills";
const HANDOFF = `${SKILLS}/workspace-handoff`;
const RELINK = "replace .claude/skills with a link to ../.agents/skills";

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

/** The refusal `sync` returns as a problem. */
function refusal(root: string) {
  const result = startSkillSync(BUNDLED_SKILLS, root);
  assert.equal(result.skillSync, null);
  return result.problem;
}

test("a fresh sync installs each skill once and links .claude/skills, keeping other skills", (t) => {
  const { root } = fixture(t);
  put(join(root, SKILLS, "own-skill", "SKILL.md"), "kept\n");
  assert.deepEqual(syncManagedSkills(BUNDLED_SKILLS, root), {
    linked: true,
    removed: [],
    updated: [...MANAGED_SKILLS],
  });
  assert.deepEqual(readdirSync(join(root, SKILLS)).sort(), ["own-skill", ...MANAGED_SKILLS]);
  assert.equal(readlinkSync(join(root, CLAUDE_SKILLS)), "../.agents/skills");
  assert.deepEqual(
    readFileSync(join(root, CLAUDE_SKILLS, "workspace-handoff/SKILL.md")),
    readFileSync(join(BUNDLED_SKILLS, "workspace-handoff/SKILL.md")),
  );
  assert.deepEqual(syncManagedSkills(BUNDLED_SKILLS, root), {
    linked: false,
    removed: [],
    updated: [],
  });
});

test("a sync keeps a committed relative or absolute link to the shared folder", (t) => {
  const { root } = fixture(t);
  mkdirSync(join(root, ".claude"));
  symlinkSync("../.agents/skills", join(root, CLAUDE_SKILLS));
  assert.deepEqual(syncManagedSkills(BUNDLED_SKILLS, root), {
    linked: false,
    removed: [],
    updated: [...MANAGED_SKILLS],
  });
  rmSync(join(root, CLAUDE_SKILLS));
  symlinkSync(join(root, SKILLS), join(root, CLAUDE_SKILLS));
  assert.deepEqual(syncManagedSkills(BUNDLED_SKILLS, root).linked, false);
  assert.equal(readlinkSync(join(root, CLAUDE_SKILLS)), join(root, SKILLS));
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
    linked: false,
    removed: [],
    updated: ["workspace-handoff"],
  });
  assert.equal(readFileSync(join(folder, "SKILL.md"), "utf8"), "v2\n");
  assert.deepEqual(readdirSync(folder), ["SKILL.md"]);
});

test("a .claude/skills folder, file or foreign link is refused before writing anything", (t) => {
  const { root, scratch } = fixture(t);
  put(join(root, CLAUDE_SKILLS, "workspace-handoff", "SKILL.md"), "old copy\n");
  assert.deepEqual(refusal(root), {
    code: "skills-layout-invalid",
    message: `.claude/skills is a folder: ${RELINK}`,
  });
  assert.equal(existsSync(join(root, ".agents")), false);

  rmSync(join(root, CLAUDE_SKILLS), { recursive: true });
  writeFileSync(join(root, CLAUDE_SKILLS), "not a link\n");
  assert.deepEqual(refusal(root), {
    code: "skills-layout-invalid",
    message: `.claude/skills is not a folder: ${RELINK}`,
  });

  rmSync(join(root, CLAUDE_SKILLS));
  mkdirSync(join(scratch, "elsewhere"));
  symlinkSync(join(scratch, "elsewhere"), join(root, CLAUDE_SKILLS));
  assert.deepEqual(refusal(root), {
    code: "skills-layout-invalid",
    message: `.claude/skills links to ${join(scratch, "elsewhere")}: ${RELINK}`,
  });
  assert.deepEqual(readdirSync(join(scratch, "elsewhere")), []);
  assert.equal(existsSync(join(root, ".agents")), false);
});

test("each of .agents, .agents/skills, the skill folder and .claude must be a real folder", (t) => {
  const { root, scratch } = fixture(t);
  mkdirSync(join(scratch, "elsewhere"));
  for (const path of [".agents", SKILLS, HANDOFF, ".claude"]) {
    rmSync(root, { recursive: true });
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(join(scratch, "elsewhere"), join(root, path));
    assert.deepEqual(refusal(root), {
      code: "skills-layout-invalid",
      message: `${path} links to ${join(scratch, "elsewhere")}: make ${path} a folder`,
    });
    rmSync(join(root, path));
    writeFileSync(join(root, path), "file\n");
    assert.deepEqual(refusal(root), {
      code: "skills-layout-invalid",
      message: `${path} is not a folder: make ${path} a folder`,
    });
  }
  assert.deepEqual(readdirSync(join(scratch, "elsewhere")), []);
});

test("a missing root is an install failure that creates nothing", (t) => {
  const { scratch } = fixture(t);
  assert.equal(refusal(join(scratch, "missing"))?.code, "skills-install-failed");
  assert.equal(existsSync(join(scratch, "missing")), false);
});
