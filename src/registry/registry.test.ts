import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import { JsonFileError } from "../core/files/durable.ts";
import { holdLock, LockBusy, LockError } from "../core/files/lock.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  clockAt,
  CODEX_TECH,
  makeFixture,
  TEST_CLOCK,
  TEST_NOW,
} from "../core/testFixtures.ts";
import { ValidationError } from "../core/validate.ts";
import { type Registry, validateRegistry } from "./schema.ts";
import { nextSessionName, sessionBase } from "./sessions.ts";
import {
  readRegistry,
  removeFromRegistry,
  RevisionConflict,
  updateRegistry,
  writtenRegistry,
} from "./store.ts";
import { fixtureSessions, sessionRecords } from "./testRegistry.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE = join(HERE, "store.ts");
const LAYOUT = join(HERE, "..", "core", "configuration", "layout.ts");
const NOW = clockAt("2026-11-04T03:00:00.000Z");

/** A root whose registry, at revision 1, holds the fixture sessions. */
function setup(): Layout {
  const layout = loadLayout(makeFixture().root);
  updateRegistry(NOW, layout, 0, (draft) => {
    draft.sessions = sessionRecords(layout.config, fixtureSessions());
  });
  return layout;
}

// A child process importing the TypeScript source directly; Node strips the types.
function childScript(body: string): string {
  return (
    `import * as registry from ${JSON.stringify(STORE)};\n` +
    `import { loadLayout } from ${JSON.stringify(LAYOUT)};\n${body}`
  );
}

function runChild(
  body: string,
  args: readonly string[],
): Promise<{ code: number | null; signal: string | null }> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript(body), ...args], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  return new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

describe("readRegistry", () => {
  it("reads a missing registry as empty at revision 0, which the first update creates", () => {
    const layout = loadLayout(makeFixture().root);
    expect(readRegistry(layout)).toMatchObject({ revision: 0, schema: 3, sessions: [] });
    expect(existsSync(layout.registryFile)).toBe(false);
    expect(writtenRegistry(layout)).toBeUndefined();
    const registry = readRegistry(setup());
    expect(registry).toMatchObject({ revision: 1, updatedAt: "2026-11-04T03:00:00.000Z" });
    expect(registry.sessions.map(({ name }) => name)).toEqual([
      "archie-tech",
      "archie-tech-codex",
      "game-coordinator",
    ]);
  });

  it.each(["final component", "dangling parent"] as const)(
    "refuses a dangling %s without writing a registry",
    (kind) => {
      const layout = setup();
      const target = join(layout.root, "missing-registry-target");
      const link = kind === "final component" ? layout.registryFile : layout.varDir;
      if (kind === "final component") {
        rmSync(layout.registryFile);
      } else {
        rmSync(layout.varDir, { recursive: true });
      }
      symlinkSync(target, link);
      for (const read of [() => readRegistry(layout), () => writtenRegistry(layout)]) {
        expect(read).toThrow(JsonFileError);
      }
      let mutated = false;
      expect(() =>
        updateRegistry(TEST_CLOCK, layout, 0, () => {
          mutated = true;
        }),
      ).toThrow();
      expect(mutated).toBe(false);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(existsSync(target)).toBe(false);
    },
  );
});

describe("validateRegistry", () => {
  const layout = loadLayout(makeFixture().root);
  const session = {
    conversation: CLAUDE_TECH,
    address: "archies-dog-walks/tech",
    harness: "claude",
    joinedAt: TEST_NOW,
    name: "archie-tech",
  };
  const registry = (...sessions: object[]) => ({
    revision: 1,
    schema: 3,
    sessions,
    updatedAt: TEST_NOW,
  });

  it("refuses a duplicate name, a conversation of two sessions and an unconfigured role", () => {
    const valid = registry(session, {
      ...session,
      conversation: CLAUDE_COORDINATOR,
      address: "archies-dog-walks/art",
      name: "archie-art",
    });
    expect(validateRegistry(layout.config, valid)).toEqual(valid);
    expect(() =>
      validateRegistry(layout.config, registry(session, { ...session, conversation: CODEX_TECH })),
    ).toThrow("/sessions/1/name: archie-tech names another session");
    expect(() =>
      validateRegistry(layout.config, registry(session, { ...session, name: "other" })),
    ).toThrow("/sessions/1/conversation: is the conversation of another session");
    expect(() =>
      validateRegistry(
        layout.config,
        registry(session, { ...session, conversation: CLAUDE_COORDINATOR, name: "other" }),
      ),
    ).toThrow("/sessions/1/harness: archies-dog-walks/tech has another claude session");
    // A one-off task is valid while its role is configured.
    const task = { ...session, address: "archies-dog-walks/tech/task-3" };
    expect(validateRegistry(layout.config, registry(task)).sessions).toHaveLength(1);
    expect(() =>
      validateRegistry(
        layout.config,
        registry({ ...task, address: "archies-dog-walks/qa/task-3" }),
      ),
    ).toThrow("/sessions/0/address: is not a configured role");
    // The same ID on another harness is another conversation.
    expect(
      validateRegistry(
        layout.config,
        registry(session, { ...session, harness: "codex", name: "other" }),
      ).sessions,
    ).toHaveLength(2);
    expect(() =>
      validateRegistry(layout.config, registry({ ...session, address: "archies-dog-walks/qa" })),
    ).toThrow("/sessions/0/address: is not a configured role");
    expect(() =>
      validateRegistry(undefined, registry({ ...session, address: "coordination-kit/operator" })),
    ).toThrow("/sessions/0/address: is reserved for Coordination Kit");
  });

  it.each(["clearedFrom", "codexResetFrom"] as const)(
    "accepts %s of at most 16 distinct conversation IDs",
    (field) => {
      const id = (n: number) => `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`;
      const chain = (length: number) => Array.from({ length }, (_, n) => id(n));
      expect(
        validateRegistry(undefined, registry({ ...session, [field]: chain(16) })),
      ).toBeTruthy();
      for (const invalid of [chain(17), [id(1), id(1)], ["not-an-id"], "x"]) {
        expect(() =>
          validateRegistry(undefined, registry({ ...session, [field]: invalid })),
        ).toThrow(ValidationError);
      }
    },
  );
});

describe("nextSessionName", () => {
  it("is the role's base, else the base with the harness", () => {
    const layout = loadLayout(makeFixture().root);
    const registry = (...names: string[]) =>
      ({
        revision: 1,
        schema: 3,
        sessions: names.map((name) => ({ name })),
        updatedAt: TEST_NOW,
      }) as unknown as Registry;
    const tech = "archies-dog-walks/tech";
    // A project with several roles names its sessions SHORT-ROLE, a project with one by its ID.
    expect(nextSessionName(registry(), layout.config, tech, "claude")).toBe("archie-tech");
    expect(nextSessionName(registry(), layout.config, "game-coordinator", "pi")).toBe(
      "game-coordinator",
    );
    expect(nextSessionName(registry("archie-tech"), layout.config, tech, "pi-roam")).toBe(
      "archie-tech-pi-roam",
    );
    // A task has its number in the name, unless that is taken or over 64 characters.
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
    const name = (address: string, ...names: string[]) =>
      nextSessionName(registry(...names), layout.config, address, "codex");
    expect(name(`${tech}/task-3`)).toBe("archie-tech-task-3");
    expect(name("game-coordinator/task-4")).toBe("game-coordinator-task-4");
    expect(name(`${tech}/task-3`, "archie-tech-task-3")).toMatch(uuid);
    // A work ID that begins with the base is the whole name.
    expect(name(`${tech}/dogs-0012`)).toBe("archie-tech-dogs-0012");
    expect(sessionBase({ projects: {} }, "ada/ada-0012")).toBe("ada-0012");
    expect(sessionBase({ projects: {} }, "ada/adam-0012")).toBe("ada-adam-0012");
    // Only a work ID is shortened.
    expect(sessionBase({ projects: {} }, "task/task-1")).toBe("task-task-1");
    const long = `archies-dog-walks/${"r".repeat(55)}/task-3`;
    expect(sessionBase(layout.config, long)).toBe(`archie-${"r".repeat(55)}-task-3`);
    expect(name(long)).toMatch(uuid);
  });
});

describe("updateRegistry", () => {
  it("increments the revision, sets updatedAt and persists the mutation", () => {
    const layout = setup();
    const next = updateRegistry(clockAt("2026-11-04T04:00:00.000Z"), layout, 1, (draft) => {
      draft.sessions.pop();
    });
    expect(next.revision).toBe(2);
    expect(next.updatedAt).toBe("2026-11-04T04:00:00.000Z");
    expect(readRegistry(layout)).toEqual(next);
  });

  it("rejects a stale revision with RevisionConflict and leaves the file unchanged", () => {
    const layout = setup();
    updateRegistry(TEST_CLOCK, layout, 1, () => undefined);
    const before = readFileSync(layout.registryFile);
    expect(() => updateRegistry(TEST_CLOCK, layout, 1, () => undefined)).toThrow(RevisionConflict);
    expect(() => removeFromRegistry(TEST_CLOCK, layout, 1, () => true)).toThrow(RevisionConflict);
    expect(readFileSync(layout.registryFile)).toEqual(before);
  });

  it("rejects an invalid result and leaves the file unchanged", () => {
    const layout = setup();
    const before = readFileSync(layout.registryFile);
    expect(() =>
      updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
        draft.sessions[0]!.harness = "other" as "claude";
      }),
    ).toThrow(ValidationError);
    expect(readFileSync(layout.registryFile)).toEqual(before);
    expect(readdirSync(layout.varDir).sort()).toEqual(["registry.json", "registry.lock"]);
  });

  it("serializes concurrent writers in separate processes without losing an update", async () => {
    const layout = setup();
    const joined = Date.parse(readRegistry(layout).sessions[0]!.joinedAt);
    const writers = 6;
    const rounds = 5;
    const body = `
const [root, rounds] = process.argv.slice(1);
const clock = () => new Date("2026-11-04T05:00:00.000Z");
const layout = loadLayout(root);
for (let round = 0; round < Number(rounds); round += 1) {
  for (;;) {
    const current = registry.readRegistry(layout);
    try {
      registry.updateRegistry(clock, layout, current.revision, (draft) => {
        // Each update adds a second, so a lost one shows in the sum.
        const [session] = draft.sessions;
        session.joinedAt = new Date(Date.parse(session.joinedAt) + 1000).toISOString();
      });
      break;
    } catch (error) {
      if (!(error instanceof registry.RevisionConflict)) throw error;
    }
  }
}`;
    const results = await Promise.all(
      Array.from({ length: writers }, () => runChild(body, [layout.root, String(rounds)])),
    );
    expect(results.every((result) => result.code === 0)).toBe(true);
    const registry = readRegistry(layout);
    expect(registry.revision).toBe(1 + writers * rounds);
    expect(Date.parse(registry.sessions[0]!.joinedAt) - joined).toBe(writers * rounds * 1000);
  });

  it("keeps the previous registry when a writer dies between the synced write and the rename", async () => {
    const layout = setup();
    const before = readFileSync(layout.registryFile);
    const body = `
const layout = loadLayout(process.argv[1]);
const clock = () => new Date("2026-11-04T05:00:00.000Z");
registry.updateRegistry(clock, layout, 1, (draft) => { draft.sessions.pop(); }, {
  onStage: (stage) => { if (stage === "synced") process.kill(process.pid, "SIGKILL"); },
});`;
    expect(await runChild(body, [layout.root])).toEqual({ code: null, signal: "SIGKILL" });
    expect(readFileSync(layout.registryFile)).toEqual(before);
    expect(readdirSync(layout.varDir).filter((name) => name.endsWith(".tmp"))).toHaveLength(1);
    holdLock(layout.registryLock, { nonBlocking: true }).release();
    expect(updateRegistry(TEST_CLOCK, layout, 1, () => undefined).revision).toBe(2);
    expect(readdirSync(layout.varDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("writes under a registry lock the caller already holds", () => {
    const fixture = makeFixture();
    const layout = loadLayout(fixture.root);
    mkdirSync(layout.varDir, { recursive: true });
    const held = holdLock(layout.registryLock);
    try {
      // A second descriptor waits on the caller's own lock.
      const update = (options: object) =>
        updateRegistry(TEST_CLOCK, layout, 0, () => undefined, options);
      expect(() => update({ timeoutSeconds: 0.1 })).toThrow(LockBusy);
      expect(update({ held, timeoutSeconds: 1 })).toMatchObject({ revision: 1 });
      // The write left the caller's lock held.
      expect(() => holdLock(layout.registryLock, { nonBlocking: true })).toThrow(LockBusy);
    } finally {
      held.release();
    }
  });

  it("rejects a held lock that is not .coordination-kit/registry.lock", () => {
    const layout = setup();
    const other = holdLock(join(layout.varDir, "other.lock"));
    try {
      expect(() =>
        updateRegistry(TEST_CLOCK, layout, 1, () => undefined, { held: other, timeoutSeconds: 1 }),
      ).toThrow(LockError);
      expect(readRegistry(layout).revision).toBe(1);
    } finally {
      other.release();
    }
  });
});
