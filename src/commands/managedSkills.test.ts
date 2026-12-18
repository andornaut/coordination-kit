import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import type { Io } from "../core/cli/io.ts";
import { VERSION } from "../core/cli/version.ts";
import { holdLock } from "../core/files/lock.ts";
import {
  bundledSkill,
  MANAGED_SKILLS,
  syncJoinedSkills,
  syncProjectSkills,
} from "./managedSkills.ts";

const SKILLS = ".agents/skills";
const MANIFEST = `${SKILLS}/.coordination-kit.json`;
const LIFECYCLE = `${SKILLS}/coordination-lifecycle/SKILL.md`;
const HANDOFF = `${SKILLS}/coordination-handoff/SKILL.md`;
const RECOVERY = `${SKILLS}/coordination-recovery/SKILL.md`;
const SESSION = `${SKILLS}/coordination-session/SKILL.md`;
const STATUS = `${SKILLS}/coordination-status/SKILL.md`;

function put(path: string, bytes: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function sha(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fixture() {
  const scratch = mkdtempSync(join(tmpdir(), "managed-skills-"));
  const root = join(scratch, "project");
  mkdirSync(root);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  const io: Io = { cwd: root, env: {}, err: () => {}, out: () => {} };
  return { io, root, scratch };
}

function versionedBundle(
  io: Io,
  directory: string,
  overrides: Partial<Record<keyof typeof MANAGED_SKILLS, string>>,
) {
  const entry = join(directory, "dist", "cli.js");
  for (const [key, name] of Object.entries(MANAGED_SKILLS)) {
    const bytes = overrides[key as keyof typeof MANAGED_SKILLS] ?? bundledSkill(io, name);
    put(join(directory, "skills", name, "SKILL.md"), bytes);
  }
  return { ...io, entry };
}

function manifest(root: string): { version?: string; skills: Record<string, unknown> } {
  return JSON.parse(readFileSync(join(root, MANIFEST), "utf8")) as {
    version?: string;
    skills: Record<string, unknown>;
  };
}

describe("managed skill sync", () => {
  it("adopts identical bytes in place, records the version and leaves other skills alone", () => {
    const { io, root } = fixture();
    const lifecycle = bundledSkill(io, MANAGED_SKILLS.lifecycle);
    put(join(root, LIFECYCLE), lifecycle);
    put(join(root, SKILLS, "unrelated", "SKILL.md"), "User skill.");
    const stat = lstatSync(join(root, LIFECYCLE));
    expect(syncProjectSkills(io, root, "codex")).toMatchObject({
      harness: "codex",
      manifest: MANIFEST,
      skills: [
        { action: "installed", skill: "cleanup" },
        { action: "adopted", sha256: sha(lifecycle), skill: "lifecycle" },
        { action: "installed", skill: "review" },
        { action: "installed", skill: "session" },
        { action: "installed", skill: "status" },
      ],
      status: "synced",
    });
    expect(lstatSync(join(root, LIFECYCLE)).ino).toBe(stat.ino);
    expect(readFileSync(join(root, SKILLS, "unrelated", "SKILL.md"), "utf8")).toBe("User skill.");
    expect(existsSync(join(root, SESSION))).toBe(true);
    expect(existsSync(join(root, HANDOFF))).toBe(false);
    expect(existsSync(join(root, RECOVERY))).toBe(false);
    for (const name of ["agent-cleanup", "coordination-work-review"]) {
      expect(existsSync(join(root, SKILLS, name, "SKILL.md"))).toBe(true);
    }
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(manifest(root).version).toBe(VERSION);
    const before = lstatSync(join(root, MANIFEST));
    expect(syncProjectSkills(io, root, "codex")).toMatchObject({
      skills: Array.from({ length: 5 }, () => ({ action: "unchanged" })),
    });
    expect(lstatSync(join(root, MANIFEST)).ino).toBe(before.ino);
  });

  it("preflights every skill and reports unmanaged bytes without writing anything", () => {
    const { io, root } = fixture();
    put(join(root, STATUS), "Local status.");
    expect(syncProjectSkills(io, root, "codex")).toMatchObject({
      conflicts: [{ path: STATUS, reason: "unmanaged-bytes", sha256: sha("Local status.") }],
      status: "conflict",
    });
    expect(existsSync(join(root, MANIFEST))).toBe(false);
    expect(existsSync(join(root, LIFECYCLE))).toBe(false);
    expect(readFileSync(join(root, STATUS), "utf8")).toBe("Local status.");
  });

  it("updates prior managed bytes and resumes an intent with one file already replaced", () => {
    const { io, root, scratch } = fixture();
    expect(syncProjectSkills(io, root, "codex").status).toBe("synced");
    const second = versionedBundle(io, join(scratch, "bundle"), {
      lifecycle: "Second lifecycle.",
      status: "Second status.",
    });
    const lifecycleBefore = sha(readFileSync(join(root, LIFECYCLE)));
    const statusBefore = sha(readFileSync(join(root, STATUS)));
    // An interrupted update published its intent and replaced one of the two files.
    const current = manifest(root);
    current.skills.lifecycle = { previous: lifecycleBefore, sha256: sha("Second lifecycle.") };
    current.skills.status = { previous: statusBefore, sha256: sha("Second status.") };
    delete current.version;
    put(join(root, MANIFEST), JSON.stringify(current));
    put(join(root, LIFECYCLE), "Second lifecycle.");

    expect(syncProjectSkills(second, root, "codex")).toMatchObject({
      skills: [
        { action: "unchanged", skill: "cleanup" },
        { action: "unchanged", skill: "lifecycle" },
        { action: "unchanged", skill: "review" },
        { action: "unchanged", skill: "session" },
        { action: "updated", skill: "status" },
      ],
      status: "synced",
    });
    expect(readFileSync(join(root, MANIFEST), "utf8")).not.toContain("previous");
    expect(readFileSync(join(root, STATUS), "utf8")).toBe("Second status.");
    put(join(root, STATUS), "Edited.");
    expect(syncProjectSkills(second, root, "codex")).toMatchObject({
      conflicts: [{ path: STATUS, reason: "unmanaged-bytes" }],
    });
    expect(readFileSync(join(root, STATUS), "utf8")).toBe("Edited.");
  });

  it("stops managing the retired handoff and recovery skills and leaves their files in place", () => {
    const { io, root } = fixture();
    expect(syncProjectSkills(io, root, "codex").status).toBe("synced");
    put(join(root, HANDOFF), "Earlier handoff.");
    put(join(root, RECOVERY), "Earlier recovery.");
    const current = manifest(root);
    current.skills.handoff = { sha256: sha("Earlier handoff.") };
    current.skills.recovery = {
      previous: sha("Older recovery."),
      sha256: sha("Earlier recovery."),
    };
    current.version = "19.0.0";
    put(join(root, MANIFEST), JSON.stringify(current));

    const result = syncProjectSkills(io, root, "codex");
    expect(result).toMatchObject({
      skills: Array.from({ length: 5 }, () => ({ action: "unchanged" })),
      status: "synced",
    });
    expect(Object.keys(manifest(root).skills).sort()).toEqual(Object.keys(MANAGED_SKILLS).sort());
    expect(manifest(root).version).toBe(VERSION);
    expect(readFileSync(join(root, HANDOFF), "utf8")).toBe("Earlier handoff.");
    expect(readFileSync(join(root, RECOVERY), "utf8")).toBe("Earlier recovery.");
  });

  it("refuses symlink entries and malformed manifests without touching the destinations", () => {
    const { io, root, scratch } = fixture();
    const original = join(scratch, "outside.md");
    put(original, "Outside.");
    mkdirSync(dirname(join(root, STATUS)), { recursive: true });
    symlinkSync(original, join(root, STATUS));
    expect(syncProjectSkills(io, root, "codex")).toMatchObject({
      conflicts: [{ path: STATUS, reason: "not-regular-file" }],
    });
    expect(readFileSync(original, "utf8")).toBe("Outside.");
    expect(existsSync(join(root, MANIFEST))).toBe(false);
    put(
      join(root, MANIFEST),
      JSON.stringify({ schema: 1, skills: { "../outside": { sha256: sha("Outside.") } } }),
    );
    expect(syncProjectSkills(io, root, "codex")).toMatchObject({
      conflicts: [{ path: MANIFEST, reason: "invalid-manifest" }],
    });
    const outside = join(scratch, "other-harness");
    mkdirSync(outside);
    symlinkSync(outside, join(root, ".claude"), "dir");
    expect(syncProjectSkills(io, root, "claude")).toMatchObject({
      conflicts: [{ path: ".claude", reason: "not-directory" }],
      status: "conflict",
    });
    expect(existsSync(join(outside, "skills"))).toBe(false);
  });

  it("returns a conflict while another sync holds the checkout", () => {
    const { io, root } = fixture();
    const lock = holdLock(root, { readOnly: true });
    try {
      expect(syncProjectSkills(io, root, "codex")).toMatchObject({
        conflicts: [{ path: MANIFEST, reason: "sync-in-progress" }],
        status: "conflict",
      });
    } finally {
      lock.release();
    }
    expect(existsSync(join(root, SKILLS))).toBe(false);
  });
});

describe("role join skill sync", () => {
  it("syncs on a new binding or another recorded version, and skips a current sync", () => {
    const { io, root } = fixture();
    expect(syncJoinedSkills(io, root, "claude", false)).toMatchObject({ status: "synced" });
    expect(syncJoinedSkills(io, root, "claude", false)).toBeNull();
    expect(syncJoinedSkills(io, root, "claude", true)).toMatchObject({ status: "synced" });
    const path = join(root, ".claude/skills/.coordination-kit.json");
    const recorded = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...recorded, version: "0.0.1" }));
    expect(syncJoinedSkills(io, root, "claude", false)).toMatchObject({ status: "synced" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ version: VERSION });
  });

  it("reports an unavailable sync instead of throwing", () => {
    const { io, scratch } = fixture();
    expect(syncJoinedSkills(io, join(scratch, "missing"), "codex", true)).toMatchObject({
      status: "unavailable",
    });
  });
});
