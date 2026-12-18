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

import { describe, expect, it } from "vitest";

import type { Io } from "../core/cli/io.ts";
import { MANAGED_SKILLS, syncJoinedSkills } from "./managedSkills.ts";

const SKILLS = ".agents/skills";
const CLAUDE_SKILLS = ".claude/skills";
const LIFECYCLE = `${SKILLS}/coordination-lifecycle/SKILL.md`;
const MIGRATE = "run the Coordination Kit 21 migration or";
const RELINK = `${MIGRATE} replace .claude/skills with a link to ../.agents/skills`;

function put(path: string, bytes: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function fixture() {
  const scratch = mkdtempSync(join(tmpdir(), "managed-skills-"));
  const root = join(scratch, "project");
  mkdirSync(root);
  const io: Io = { cwd: root, env: {}, err: () => {}, out: () => {} };
  return { io, root, scratch };
}

/** An installed kit whose bundled skills are `files`, keyed by skill name. */
function kit(scratch: string, io: Io, files: Record<string, Record<string, string>>): Io {
  for (const name of MANAGED_SKILLS) {
    for (const [file, bytes] of Object.entries(files[name] ?? { "SKILL.md": `${name}\n` })) {
      put(join(scratch, "kit", "skills", name, file), bytes);
    }
  }
  return { ...io, entry: join(scratch, "kit", "dist", "cli.js") };
}

/** The refusal `sync` throws, as its code and reason. */
function refusal(sync: () => unknown): { code: string; reason: string } {
  try {
    sync();
  } catch (error) {
    const { code, reason } = error as { code: string; reason: string };
    return { code, reason };
  }
  throw new Error("expected a refusal");
}

describe("managed skill sync", () => {
  it("installs each skill once, links .claude/skills when missing and removes retired folders", () => {
    const { io, root } = fixture();
    put(join(root, SKILLS, "agent-cleanup", "SKILL.md"), "retired\n");
    put(join(root, SKILLS, "coordination-recovery", "SKILL.md"), "retired\n");
    put(join(root, SKILLS, "own-skill", "SKILL.md"), "kept\n");
    expect(syncJoinedSkills(io, root)).toEqual({
      linked: true,
      removed: ["agent-cleanup", "coordination-recovery"],
      updated: [...MANAGED_SKILLS],
    });
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([...MANAGED_SKILLS, "own-skill"]);
    expect(readlinkSync(join(root, CLAUDE_SKILLS))).toBe("../.agents/skills");
    expect(readFileSync(join(root, CLAUDE_SKILLS, "coordination-lifecycle/SKILL.md"))).toEqual(
      readFileSync(new URL("../../skills/coordination-lifecycle/SKILL.md", import.meta.url)),
    );
    expect(syncJoinedSkills(io, root)).toBeNull();
    // An absolute link that resolves to the shared folder is kept as it is.
    rmSync(join(root, CLAUDE_SKILLS));
    symlinkSync(join(root, SKILLS), join(root, CLAUDE_SKILLS));
    expect(syncJoinedSkills(io, root)).toBeNull();
    expect(readlinkSync(join(root, CLAUDE_SKILLS))).toBe(join(root, SKILLS));
  });

  it("installs through a committed .claude/skills link, ignoring a stale sync manifest", () => {
    const { io, root } = fixture();
    put(join(root, SKILLS, "coordination-session", "SKILL.md"), "committed\n");
    put(join(root, SKILLS, "coordination-status", "SKILL.md"), "retired\n");
    put(join(root, SKILLS, ".coordination-kit.json"), "{}\n");
    mkdirSync(join(root, ".claude"));
    symlinkSync("../.agents/skills", join(root, CLAUDE_SKILLS));
    expect(syncJoinedSkills(io, root)).toEqual({
      linked: false,
      removed: ["coordination-status"],
      updated: [...MANAGED_SKILLS],
    });
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([
      ".coordination-kit.json",
      ...MANAGED_SKILLS,
    ]);
    expect(syncJoinedSkills(io, root)).toBeNull();
  });

  it("refuses a .claude/skills folder, file or foreign link before writing anything", () => {
    const { io, root, scratch } = fixture();
    put(join(root, CLAUDE_SKILLS, "coordination-session", "SKILL.md"), "old copy\n");
    expect(refusal(() => syncJoinedSkills(io, root))).toEqual({
      code: "skills-layout-invalid",
      reason: `.claude/skills is a folder: ${RELINK}`,
    });
    expect(existsSync(join(root, ".agents"))).toBe(false);
    expect(readdirSync(join(root, CLAUDE_SKILLS))).toEqual(["coordination-session"]);

    rmSync(join(root, CLAUDE_SKILLS), { recursive: true });
    writeFileSync(join(root, CLAUDE_SKILLS), "not a link\n");
    expect(refusal(() => syncJoinedSkills(io, root))).toEqual({
      code: "skills-layout-invalid",
      reason: `.claude/skills is not a folder: ${RELINK}`,
    });

    rmSync(join(root, CLAUDE_SKILLS));
    mkdirSync(join(scratch, "elsewhere"));
    symlinkSync(join(scratch, "elsewhere"), join(root, CLAUDE_SKILLS));
    expect(refusal(() => syncJoinedSkills(io, root))).toEqual({
      code: "skills-layout-invalid",
      reason: `.claude/skills links to ${join(scratch, "elsewhere")}: ${RELINK}`,
    });
    expect(readdirSync(join(scratch, "elsewhere"))).toEqual([]);
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  it("refuses a linked skill folder and reports a missing checkout as an install failure", () => {
    const { io, root, scratch } = fixture();
    mkdirSync(join(root, SKILLS), { recursive: true });
    mkdirSync(join(scratch, "elsewhere"));
    symlinkSync(join(scratch, "elsewhere"), join(root, SKILLS, "coordination-session"));
    expect(refusal(() => syncJoinedSkills(io, root))).toEqual({
      code: "skills-layout-invalid",
      reason:
        `.agents/skills/coordination-session links to ${join(scratch, "elsewhere")}: ` +
        `${MIGRATE} make .agents/skills/coordination-session a folder`,
    });
    expect(readdirSync(join(root, SKILLS))).toEqual(["coordination-session"]);
    expect(refusal(() => syncJoinedSkills(io, join(scratch, "missing")))).toMatchObject({
      code: "skills-install-failed",
    });
    expect(existsSync(join(scratch, "missing"))).toBe(false);
  });

  it("overwrites local edits and drops files the kit no longer bundles", () => {
    const { io, root, scratch } = fixture();
    const folder = join(root, SKILLS, "coordination-lifecycle");
    const installed = kit(scratch, io, {
      "coordination-lifecycle": { "SKILL.md": "v1\n", "reference.md": "detail\n" },
    });
    syncJoinedSkills(installed, root);
    expect(readFileSync(join(folder, "reference.md"), "utf8")).toBe("detail\n");
    writeFileSync(join(root, LIFECYCLE), "local edit\n");
    writeFileSync(join(folder, "notes.md"), "stray\n");
    rmSync(join(scratch, "kit"), { recursive: true });
    const upgraded = kit(scratch, io, { "coordination-lifecycle": { "SKILL.md": "v2\n" } });
    expect(syncJoinedSkills(upgraded, root)).toEqual({
      linked: false,
      removed: [],
      updated: ["coordination-lifecycle"],
    });
    expect(readFileSync(join(root, LIFECYCLE), "utf8")).toBe("v2\n");
    expect(readdirSync(folder)).toEqual(["SKILL.md"]);
  });
});
