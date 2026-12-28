import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  JsonFileError,
  readJson,
  readJsonIfExists,
  writeDurable,
  writeJsonDurable,
} from "./durable.ts";

const ownership = vi.hoisted(() => ({ error: null as Error | null, calls: [] as string[] }));

// Inject an ownership failure while every other filesystem operation keeps its real implementation.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    fchmodSync: (fd: number, mode: number) => {
      ownership.calls.push("chmod");
      actual.fchmodSync(fd, mode);
    },
    fchownSync: (fd: number, uid: number, gid: number) => {
      ownership.calls.push("chown");
      if (ownership.error !== null) {
        throw ownership.error;
      }
      actual.fchownSync(fd, uid, gid);
    },
  };
});

beforeEach(() => {
  ownership.error = null;
  ownership.calls = [];
});

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "durable-"));
}

describe("writeDurable", () => {
  it("replaces the target with exact bytes and the requested mode, leaving no temp file", () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    writeFileSync(path, "old");
    writeDurable(path, "new\n", { mode: 0o640 });
    expect(readFileSync(path, "utf8")).toBe("new\n");
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir)).toEqual(["state.json"]);
    expect(ownership.calls).toEqual(["chmod"]);
  });

  it.each([false, true])(
    "applies current-user ownership, mode and bytes with exclusive=%s",
    (exclusive) => {
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      if (uid === undefined || gid === undefined) {
        return;
      }
      const dir = scratch();
      const path = join(dir, "state.json");
      if (!exclusive) {
        writeFileSync(path, "old\n");
      }
      writeDurable(path, "new\n", { exclusive, mode: 0o640, owner: { uid, gid } });
      const found = statSync(path);
      expect(found.uid).toBe(uid);
      expect(found.gid).toBe(gid);
      expect(found.mode & 0o777).toBe(0o640);
      expect(readFileSync(path, "utf8")).toBe("new\n");
      expect(readdirSync(dir)).toEqual(["state.json"]);
      expect(ownership.calls).toEqual(["chown", "chmod"]);
    },
  );

  it("syncs the temp file before the rename and keeps the old target until then", () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    writeFileSync(path, "old");
    const stages: string[] = [];
    writeDurable(path, "new", {
      onStage: (stage, temp) => {
        stages.push(stage);
        if (stage === "synced") {
          expect(readFileSync(path, "utf8")).toBe("old");
          expect(readFileSync(temp, "utf8")).toBe("new");
        }
      },
    });
    expect(stages).toEqual(["synced", "renamed"]);
  });

  it("removes its temp file and leaves the target unchanged when the write fails", () => {
    const dir = scratch();
    const path = join(dir, "state.json");
    writeFileSync(path, "old");
    expect(() =>
      writeDurable(path, "new", {
        onStage: () => {
          throw new Error("interrupted");
        },
      }),
    ).toThrow("interrupted");
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });

  it.each([false, true])(
    "cleans up and leaves an existing target unchanged when ownership fails with exclusive=%s",
    (exclusive) => {
      const dir = scratch();
      const path = join(dir, "state.json");
      writeFileSync(path, "old\n");
      chmodSync(path, 0o640);
      const before = statSync(path);
      ownership.error = new Error("ownership refused");
      expect(() =>
        writeDurable(path, "new\n", {
          exclusive,
          mode: 0o600,
          owner: { uid: 12345, gid: 54321 },
        }),
      ).toThrow("ownership refused");
      const after = statSync(path);
      expect(readFileSync(path, "utf8")).toBe("old\n");
      expect(after.mode & 0o777).toBe(0o640);
      expect(after.uid).toBe(before.uid);
      expect(after.gid).toBe(before.gid);
      expect(readdirSync(dir)).toEqual(["state.json"]);
      expect(ownership.calls).toEqual(["chown"]);
    },
  );
});

describe("JSON helpers", () => {
  it("round-trips JSON and distinguishes missing from invalid files", () => {
    const dir = scratch();
    const path = join(dir, "value.json");
    writeJsonDurable(path, { a: 1 });
    expect(readJson(path)).toEqual({ a: 1 });
    expect(readJsonIfExists(join(dir, "absent.json"))).toBeUndefined();
    expect(() => readJson(join(dir, "absent.json"))).toThrow(JsonFileError);
    writeFileSync(path, "{");
    expect(() => readJsonIfExists(path)).toThrow("invalid JSON");
  });

  it("records errno metadata without changing missing-file absence", () => {
    const dir = scratch();
    const path = join(dir, "absent.json");
    expect(readJsonIfExists(path)).toBeUndefined();
    let failure: unknown;
    try {
      readJson(path);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(JsonFileError);
    expect(failure).toMatchObject({ code: "ENOENT", path });
  });

  it("keeps read-based absence semantics for a dangling entry", () => {
    const dir = scratch();
    const link = join(dir, "link.json");
    symlinkSync(join(dir, "absent.json"), link);
    // Ownership callers use lstat before readJson. This helper keeps its existing read semantics.
    expect(readJsonIfExists(link)).toBeUndefined();
  });
});

it("a write removes the old temp files of killed writers of its file only", () => {
  const directory = mkdtempSync(join(tmpdir(), "durable-stale-"));
  const path = join(directory, "a.json");
  // No process has a PID above the kernel's maximum.
  const temp = (name: string, pid: number) => `.${name}.${pid}.0123456789ab.tmp`;
  const kept = [temp("a.json", process.pid), temp("b.json", 2 ** 30), ".a.json.mine.tmp"];
  const old = Date.now() / 1000 - 7200;
  for (const name of [...kept, temp("a.json", 2 ** 30)]) {
    writeFileSync(join(directory, name), "");
    utimesSync(join(directory, name), old, old);
  }
  // A process outside a sandbox looks dead in it, and can still be writing this one.
  const young = temp("a.json", 2 ** 30 + 1);
  writeFileSync(join(directory, young), "");
  kept.push(young);
  writeDurable(path, "{}\n");
  expect(readdirSync(directory).sort()).toEqual([...kept, "a.json"].sort());
});
