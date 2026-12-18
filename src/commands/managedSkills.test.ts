import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
const LIFECYCLE = `${SKILLS}/coordination-lifecycle/SKILL.md`;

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
  it("installs every managed skill, removes retired ones, then reports nothing until the kit changes", () => {
    const { io, root } = fixture();
    put(join(root, SKILLS, "agent-cleanup", "SKILL.md"), "retired\n");
    put(join(root, SKILLS, "coordination-status", "SKILL.md"), "retired\n");
    expect(syncJoinedSkills(io, root, "codex")).toEqual({
      harness: "codex",
      removed: ["agent-cleanup", "coordination-status"],
      status: "synced",
      updated: [...MANAGED_SKILLS],
    });
    expect(readdirSync(join(root, SKILLS)).sort()).toEqual([...MANAGED_SKILLS]);
    expect(readFileSync(join(root, LIFECYCLE))).toEqual(
      readFileSync(new URL("../../skills/coordination-lifecycle/SKILL.md", import.meta.url)),
    );
    expect(syncJoinedSkills(io, root, "codex")).toBeNull();
  });

  it("overwrites local edits and drops files the kit no longer bundles", () => {
    const { io, root, scratch } = fixture();
    const folder = join(root, SKILLS, "coordination-lifecycle");
    const installed = kit(scratch, io, {
      "coordination-lifecycle": { "SKILL.md": "v1\n", "reference.md": "detail\n" },
    });
    syncJoinedSkills(installed, root, "codex");
    expect(readFileSync(join(folder, "reference.md"), "utf8")).toBe("detail\n");
    writeFileSync(join(root, LIFECYCLE), "local edit\n");
    writeFileSync(join(folder, "notes.md"), "stray\n");
    rmSync(join(scratch, "kit"), { recursive: true });
    const upgraded = kit(scratch, io, { "coordination-lifecycle": { "SKILL.md": "v2\n" } });
    expect(syncJoinedSkills(upgraded, root, "codex")).toMatchObject({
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
    expect(syncJoinedSkills(io, root, "codex")).toMatchObject({ status: "unavailable" });
    expect(syncJoinedSkills(io, join(scratch, "missing"), "claude")).toMatchObject({
      status: "unavailable",
    });
    expect(existsSync(join(scratch, "missing"))).toBe(false);
  });
});
