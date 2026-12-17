import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { loadLayout } from "../../core/configuration/layout.ts";
import { systemGit } from "../../core/git.ts";
import {
  coordinatorConfig,
  TEST_CONTEXT,
  TEST_GIT,
  writeFixtureJson,
} from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { Store } from "../db.ts";
import { recordSession } from "../sessions/handoffs.ts";
import { COORDINATOR, storeFixture } from "../testStore.ts";
import { GENESIS } from "../types.ts";
import { type CutoverReceipt, fileAuthority } from "./authority.ts";

function fixture(mode: "workspace" | "standalone" = "workspace") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "file-authority-")));
  TEST_GIT(root, ["init", "-q", "--initial-branch=main"]);
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  if (mode === "standalone") {
    writeFixtureJson(join(root, "coordination-kit.json"), {
      apps: { fixture: { path: "." } },
      review: [],
      schema: 2,
    });
  } else {
    writeFixtureJson(join(root, "coordination-kit.json"), coordinatorConfig());
  }
  const layout = loadLayout(root);
  const legacyPath = join(layout.varDir, "coordination.db");
  const marker = join(layout.varDir, "coordination-authority.json");
  const path = join(layout.varDir, "coordination");
  const witness = join(path, "source-fence.json");
  const authority = (create = false) => fileAuthority(TEST_GIT, layout, { create });
  return { authority, layout, legacyPath, marker, path, root, witness };
}

const PREPARED = {
  head: { hash: "a".repeat(64), seq: 42 },
  id: "00000000-0000-4000-8000-000000000001",
  phase: "prepared",
  proof: "b".repeat(64),
  schema: 1,
} as const satisfies Omit<CutoverReceipt, "legacyPath" | "root">;

function activatedFixture() {
  const fx = fixture();
  const prepared = { ...PREPARED, legacyPath: fx.legacyPath, root: fx.root } as const;
  const active = { ...prepared, phase: "active" } as const;
  mkdirSync(fx.path, { recursive: true });
  writeFixtureJson(fx.marker, active);
  writeFixtureJson(fx.witness, prepared);
  return { ...fx, active, prepared };
}

describe("file authority bootstrap", () => {
  it.each(["workspace", "standalone"] as const)("creates only on write in %s mode", (mode) => {
    const { authority, layout, legacyPath, marker, path, root, witness } = fixture(mode);
    expect(authority()).toBeNull();
    expect(existsSync(layout.varDir)).toBe(false);

    const initialized = authority(true);
    expect(initialized).toMatchObject({
      kind: "files",
      path,
      receipt: { head: { hash: GENESIS, seq: 0 }, legacyPath, phase: "active", root, schema: 1 },
    });
    expect(authority()).toEqual(initialized);
    expect(authority(true)).toEqual(initialized);
    expect(existsSync(legacyPath)).toBe(false);
    expect(readdirSync(path)).toEqual(["source-fence.json"]);
    expect(JSON.parse(readFileSync(witness, "utf8"))).toEqual({
      ...initialized?.receipt,
      phase: "prepared",
    });
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual(initialized?.receipt);
  });

  it("resumes first publication using the identical genesis witness", () => {
    const { authority, marker } = fixture();
    const initialized = authority(true);
    unlinkSync(marker);
    expect(authority()).toBeNull();
    expect(existsSync(marker)).toBe(false);
    expect(authority(true)).toEqual(initialized);
  });

  it("blocks legacy DB files or sidecars before creating a fresh authority", () => {
    const { authority, layout, legacyPath, marker, path } = fixture();
    mkdirSync(layout.varDir);
    for (const name of [legacyPath, `${legacyPath}-wal`]) {
      writeFileSync(name, "Bytes of a legacy source");
      expect(() => authority()).toThrow("file-authority-legacy-state");
      expect(() => authority(true)).toThrow("file-authority-legacy-state");
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(path)).toBe(false);
      expect(readFileSync(name, "utf8")).toBe("Bytes of a legacy source");
      unlinkSync(name);
    }
  });

  it("blocks an unqualified former local database before creating canonical workspace state", () => {
    const { authority, layout, root } = fixture("workspace");
    mkdirSync(join(root, "var"));
    writeFileSync(join(root, "var", "coordination.db-wal"), "Legacy source sidecar");
    expect(() => authority()).toThrow("file-authority-legacy-state");
    expect(() => authority(true)).toThrow("file-authority-legacy-state");
    expect(existsSync(layout.varDir)).toBe(false);
  });

  it("refuses an unignored or redirected state path", () => {
    const { authority, layout, root } = fixture();
    writeFileSync(join(root, ".gitignore"), "");
    expect(() => authority(true)).toThrow("state-not-ignored");
    expect(existsSync(layout.varDir)).toBe(false);
    symlinkSync(root, layout.varDir, "dir");
    expect(() => authority()).toThrow("file-authority-non-primary-checkout");
  });

  it("lets a Git failure propagate rather than refuse", () => {
    const { layout } = fixture();
    const git = systemGit({ PATH: "/nonexistent" });
    expect(() => fileAuthority(git, layout, { create: true })).toThrow(/^git-unavailable/);
    expect(existsSync(layout.varDir)).toBe(false);
  });

  it("refuses an orphaned journal without an active marker", () => {
    const { authority, marker, path } = fixture();
    mkdirSync(join(path, "journal"), { recursive: true });
    expect(() => authority()).toThrow("file-authority-selector-missing");
    expect(() => authority(true)).toThrow("file-authority-selector-missing");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("activated fleet file authority", () => {
  it("reopens and extends a canonical workspace journal", () => {
    const { root } = storeFixture();
    const old = loadLayout(root);
    const registry = readRegistry(old);
    const original = Store.forLayout(TEST_CONTEXT, old);
    const record = (store: Store, key: string) =>
      recordSession(
        store,
        { nativeId: COORDINATOR, role: "game-coordinator" },
        { cwd: root, harness: "claude", key, version: "test" },
      );
    const first = record(original, "before-move");
    const before = original.verify();
    original.close();

    const current = loadLayout(root);
    expect(readRegistry(current)).toEqual(registry);
    const reopened = Store.forLayout(TEST_CONTEXT, current);
    try {
      expect(reopened.verify()).toEqual(before);
      expect(reopened.events().map(({ kind }) => kind)).toEqual([
        "store.upgraded",
        "session.started",
      ]);
      expect(reopened.events().at(-1)).toEqual(first);
      const added = record(reopened, "after-move");
      expect(added.prevHash).toBe(before.head.hash);
      expect(reopened.verify().head).toEqual({ hash: added.hash, seq: before.head.seq + 1 });
    } finally {
      reopened.close();
    }
  });

  it("reads a preserved receipt whose legacy store was in a former external state root", () => {
    const { authority, marker, path, root, witness } = fixture();
    const prepared = { ...PREPARED, legacyPath: "/former/state/coordination.db", root } as const;
    const active = { ...prepared, phase: "active" } as const;
    mkdirSync(path, { recursive: true });
    writeFixtureJson(marker, active);
    writeFixtureJson(witness, prepared);
    expect(authority()).toEqual({ kind: "files", path, receipt: active });
    expect(JSON.parse(readFileSync(witness, "utf8"))).toEqual(prepared);
  });

  it("follows an earlier checkout rebind whose intent moved into the state directory", () => {
    const { authority, layout, marker, path, root, witness } = fixture();
    const from = join(tmpdir(), `retired-checkout-${process.pid}-${Date.now()}`);
    const prepared = { ...PREPARED, legacyPath: "/former/state/coordination.db", root: from };
    const active = { ...prepared, phase: "active" } as const;
    mkdirSync(path, { recursive: true });
    writeFixtureJson(marker, active);
    writeFixtureJson(witness, prepared);
    expect(() => authority()).toThrow("file-authority-binding-mismatch");

    const id = (file: string) => {
      const stat = lstatSync(file, { bigint: true });
      return `${stat.dev}:${stat.ino}`;
    };
    const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    const intent = {
      from,
      identity: {
        authoritySha256: digest(marker),
        checkout: id(root),
        external: "0:0",
        git: id(join(root, ".git")),
        journal: id(path),
        pointerSha256: "c".repeat(64),
        runtime: id(layout.varDir),
        sourceFenceSha256: digest(witness),
      },
      phase: "prepared",
      schema: 1,
      stateRoot: "/former/state",
      to: root,
    };
    const intentFile = join(layout.varDir, `checkout-rebind-${PREPARED.id}.json`);
    const activate = () =>
      writeFileSync(
        join(layout.varDir, "checkout-rebind.json"),
        `${JSON.stringify({ phase: "active", preparedSha256: digest(intentFile), schema: 1 })}\n`,
      );
    writeFixtureJson(intentFile, intent);
    activate();
    expect(authority()).toEqual({ kind: "files", path, receipt: active });

    writeFixtureJson(intentFile, { ...intent, identity: { ...intent.identity, checkout: "0:0" } });
    expect(() => authority()).toThrow("rebind-incomplete");
    activate();
    expect(() => authority()).toThrow("rebind-binding");
  });

  it("recognizes the retained fleet evidence regardless of the legacy DB's presence", () => {
    const { active, authority, legacyPath, path } = activatedFixture();
    const expected = { kind: "files", path, receipt: active };
    expect(authority()).toEqual(expected);
    writeFileSync(legacyPath, "This content has never been a SQLite database");
    expect(authority()).toEqual(expected);
    expect(authority(true)).toEqual(expected);
    expect(readFileSync(legacyPath, "utf8")).toBe("This content has never been a SQLite database");
  });

  it("rejects a prepared-only selector and missing or mismatched witnesses", () => {
    const { active, authority, marker, prepared, witness } = activatedFixture();
    writeFixtureJson(marker, prepared);
    expect(() => authority(true)).toThrow("file-authority-cutover-pending");
    writeFixtureJson(marker, active);
    unlinkSync(witness);
    expect(() => authority()).toThrow("file-authority-source-fence-mismatch");
    writeFixtureJson(witness, { ...prepared, proof: "c".repeat(64) });
    expect(() => authority()).toThrow("file-authority-source-fence-mismatch");
  });

  it("rejects the original journal when its authority marker is lost", () => {
    const { authority, marker } = activatedFixture();
    unlinkSync(marker);
    expect(() => authority()).toThrow("file-authority-selector-missing");
    expect(() => authority(true)).toThrow("file-authority-selector-missing");
  });
});
