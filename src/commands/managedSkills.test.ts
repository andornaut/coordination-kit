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
const LACKING = "so Claude Code lacks the managed skills";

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

describe("managed skill sync", () => {
  it("installs each skill once, links .claude/skills when missing and removes retired copies", () => {
    const { io, root } = fixture();
    put(join(root, SKILLS, "agent-cleanup", "SKILL.md"), "retired\n");
    put(join(root, SKILLS, "coordination-recovery", "SKILL.md"), "retired\n");
    put(join(root, ".codex/skills/coordination-handoff", "SKILL.md"), "retired\n");
    put(join(root, ".codex/skills/coordination-session", "SKILL.md"), "old copy\n");
    put(join(root, SKILLS, "own-skill", "SKILL.md"), "kept\n");
    expect(syncJoinedSkills(io, root)).toEqual({
      codex: { kept: [], removed: [".codex/skills", ".codex"] },
      linked: true,
      removed: ["agent-cleanup", "coordination-handoff", "coordination-recovery"],
      status: "synced",
      updated: [...MANAGED_SKILLS],
    });
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([...MANAGED_SKILLS, "own-skill"]);
    expect(existsSync(join(root, ".codex"))).toBe(false);
    expect(readlinkSync(join(root, CLAUDE_SKILLS))).toBe("../.agents/skills");
    expect(readFileSync(join(root, CLAUDE_SKILLS, "coordination-lifecycle/SKILL.md"))).toEqual(
      readFileSync(new URL("../../skills/coordination-lifecycle/SKILL.md", import.meta.url)),
    );
    expect(syncJoinedSkills(io, root)).toBeNull();
    // Any link that resolves to the shared folder is kept as it is.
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
      codex: { kept: [], removed: [] },
      linked: false,
      removed: ["coordination-status"],
      status: "synced",
      updated: [...MANAGED_SKILLS],
    });
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([
      ".coordination-kit.json",
      ...MANAGED_SKILLS,
    ]);
    expect(readlinkSync(join(root, CLAUDE_SKILLS))).toBe("../.agents/skills");
    expect(syncJoinedSkills(io, root)).toBeNull();
  });

  it("reports a .claude/skills folder, removing only the kit's own skills from it", () => {
    const { io, root } = fixture();
    put(join(root, CLAUDE_SKILLS, "coordination-session", "SKILL.md"), "old copy\n");
    put(join(root, CLAUDE_SKILLS, "coordination-status", "SKILL.md"), "retired\n");
    put(join(root, CLAUDE_SKILLS, "own-skill", "SKILL.md"), "kept\n");
    const reason =
      `.claude/skills is a folder, ${LACKING}: move its skills into .agents/skills, delete it ` +
      "and link .claude/skills to ../.agents/skills";
    expect(syncJoinedSkills(io, root)).toEqual({
      codex: { kept: [], removed: [] },
      linked: false,
      reason,
      removed: ["coordination-status"],
      status: "partial",
      updated: [...MANAGED_SKILLS],
    });
    expect(readdirSync(join(root, CLAUDE_SKILLS))).toEqual(["own-skill"]);
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([...MANAGED_SKILLS]);
    // The notice repeats on every join until the owner replaces the folder.
    expect(syncJoinedSkills(io, root)).toEqual({
      codex: { kept: [], removed: [] },
      linked: false,
      reason,
      removed: [],
      status: "partial",
      updated: [],
    });
  });

  it("reports and keeps a .claude/skills link to anywhere else", () => {
    const { io, root, scratch } = fixture();
    mkdirSync(join(root, ".claude"));
    mkdirSync(join(scratch, "elsewhere"));
    symlinkSync(join(scratch, "elsewhere"), join(root, CLAUDE_SKILLS));
    expect(syncJoinedSkills(io, root)).toMatchObject({
      linked: false,
      reason: `.claude/skills links to ${join(scratch, "elsewhere")}, not ../.agents/skills, ${LACKING}`,
      status: "partial",
      updated: [...MANAGED_SKILLS],
    });
    expect(readlinkSync(join(root, CLAUDE_SKILLS))).toBe(join(scratch, "elsewhere"));
    expect(readdirSync(join(scratch, "elsewhere"))).toEqual([]);
  });

  it("removes Codex links to the shared skills and keeps everything else in .codex", () => {
    const { io, root, scratch } = fixture();
    const codex = join(root, ".codex/skills");
    mkdirSync(join(scratch, "elsewhere"));
    put(join(root, SKILLS, "own-skill", "SKILL.md"), "kept\n");
    put(join(codex, "codex-only", "SKILL.md"), "kept\n");
    put(join(codex, "coordination-status", "SKILL.md"), "retired\n");
    symlinkSync("../../.agents/skills/own-skill", join(codex, "own-skill"));
    symlinkSync("../../.claude/skills/coordination-session", join(codex, "coordination-session"));
    symlinkSync(join(scratch, "elsewhere"), join(codex, "foreign"));
    expect(syncJoinedSkills(io, root)).toMatchObject({
      codex: {
        kept: [".codex/skills/codex-only", ".codex/skills/foreign"],
        removed: [".codex/skills/coordination-session", ".codex/skills/own-skill"],
      },
      removed: ["coordination-status"],
      status: "synced",
    });
    expect(readdirSync(codex)).toEqual(["codex-only", "foreign"]);
    expect(readFileSync(join(root, SKILLS, "own-skill", "SKILL.md"), "utf8")).toBe("kept\n");
    // Kept entries are reported on every join.
    expect(syncJoinedSkills(io, root)).toMatchObject({
      codex: { kept: [".codex/skills/codex-only", ".codex/skills/foreign"], removed: [] },
    });
    // A .codex/skills link to the shared folder goes, with the emptied .codex, and the managed
    // skills behind it stay.
    rmSync(join(root, ".codex"), { recursive: true });
    mkdirSync(join(root, ".codex"));
    symlinkSync("../.agents/skills", codex);
    expect(syncJoinedSkills(io, root)).toMatchObject({
      codex: { kept: [], removed: [".codex/skills", ".codex"] },
    });
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([...MANAGED_SKILLS, "own-skill"]);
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
    expect(syncJoinedSkills(upgraded, root)).toMatchObject({
      linked: false,
      updated: ["coordination-lifecycle"],
    });
    expect(readFileSync(join(root, LIFECYCLE), "utf8")).toBe("v2\n");
    expect(readdirSync(folder)).toEqual(["SKILL.md"]);
  });

  it("reports a symlinked skill folder or a missing checkout as unavailable", () => {
    const { io, root, scratch } = fixture();
    mkdirSync(join(root, SKILLS), { recursive: true });
    mkdirSync(join(scratch, "elsewhere"));
    symlinkSync(join(scratch, "elsewhere"), join(root, SKILLS, "coordination-session"));
    expect(syncJoinedSkills(io, root)).toMatchObject({ status: "unavailable" });
    expect(syncJoinedSkills(io, join(scratch, "missing"))).toMatchObject({
      status: "unavailable",
    });
    expect(existsSync(join(scratch, "missing"))).toBe(false);
  });
});
