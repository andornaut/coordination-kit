import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { main } from "../cli.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import * as durable from "../core/files/durable.ts";
import { TEST_CONTEXT, writeFixtureJson } from "../core/testFixtures.ts";
import { Store, storePath } from "../store/db.ts";
import { openQuestion } from "../store/decisions/questions.ts";
import { sha256 } from "../store/eventCodec.ts";
import {
  prepareFileHistoryReset,
  selectFileHistoryReset,
} from "../store/files/compaction/generation.ts";
import { prepareGenerationResetCheckpoint } from "../store/files/compaction/generationResetCheckpoint.ts";
import {
  digest,
  type FileCheckpointQualifier,
  tailPath,
} from "../store/files/compaction/generationSource.ts";
import { closeMessage, readInbox, sendMessage } from "../store/messages/messages.ts";
import { COORDINATOR, GAME, storeFixture } from "../store/testStore.ts";

const source = "game-coordinator";
const target = "app-coordinator";
const command = ["role", "rename", source, target];

function fixture(occupied = false) {
  const { base, layout, root } = storeFixture();
  const actor = { nativeId: COORDINATOR, role: source };
  const path = storePath(layout);
  const store = Store.forLayout(TEST_CONTEXT, layout);
  openQuestion(store, actor, { id: "q1", title: "PRIVATE TITLE" });
  const id = "00000000-0000-4000-8000-000000000030";
  sendMessage(store, actor, { body: "Retired body", id, intent: "queue", to: source });
  readInbox(store, actor);
  closeMessage(store, actor, id, { evidence: ["fixture:closed"] });
  for (const kind of ["reminder.claimed", "reminder.settled"]) {
    store.append({
      actor: { nativeId: null, role: source },
      key: kind,
      kind,
      payload: { id: "old" },
    });
  }
  const reset = store.head();
  store.close();
  const backup = join(base, "before");
  cpSync(path, backup, { recursive: true });
  const qualify: FileCheckpointQualifier = ({ tail }) =>
    prepareGenerationResetCheckpoint(tail.events, {
      head: reset,
      messageIds: new Set([id]),
      registryRevision: 1,
      wakeEventSequences: new Set(),
    });
  const prepared = prepareFileHistoryReset(path, backup, qualify);
  const selection = selectFileHistoryReset(path, backup, prepared, qualify);
  const next = Store.forLayout(TEST_CONTEXT, layout);
  next.append({
    actor: { nativeId: null, role: "delivery-kit" },
    key: "review:1",
    kind: "review.brief",
    payload: {
      game: GAME,
      messageId: "review",
      recipient: source,
      slot: 1,
      wakePlan: [{ role: occupied ? target : source }],
    },
  });
  const head = next.head();
  next.close();
  const route = { host: GAME, recipient: source, schema: 3, state: "active", targets: [] };
  writeFixtureJson(layout.routeFile, route);
  const evidence = join(base, "approved.json");
  const approved = {
    authorityDigest: digest(durable.readJson(join(layout.varDir, "coordination-authority.json"))),
    configDigest: digest(durable.readJson(layout.configFile)),
    head,
    kind: "role-rename-restore",
    publicRole: target,
    registryDigest: digest(durable.readJson(layout.registryFile)),
    registryRevision: 1,
    routeDigest: digest(route),
    schema: 1,
    selection,
    storedRole: source,
    targetAbsent: true,
  };
  const copy = join(base, "copy");
  mkdirSync(copy);
  cpSync(layout.configFile, join(copy, "config.json"));
  cpSync(layout.varDir, join(copy, "var"), { recursive: true });
  // Following the copied external pointer would invalidate this test.
  writeFileSync(join(copy, "var", "work-protocol.json"), "{");
  const restored = loadLayout(copy);
  const journal = join(tailPath(storePath(restored), selection), "journal");
  const args = (value: unknown = approved, directory = copy) => {
    writeFixtureJson(evidence, value);
    return [
      ...command,
      "--verify-restored",
      directory,
      "--evidence",
      evidence,
      "--expect-evidence",
      sha256(readFileSync(evidence)),
    ];
  };
  return { approved, args, copy, evidence, journal, reset, restored, root };
}

async function run(args: string[]) {
  let out = "",
    err = "";
  const code = await main(
    {
      cwd: "/unavailable",
      env: { COORDINATION_KIT_ROOT: "/unavailable" },
      err: (s) => (err += s),
      out: (s) => (out += s),
    },
    args,
  );
  return { code, err, out, report: out ? (JSON.parse(out) as unknown) : null };
}

function inventory(root: string) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(root, name);
      const stat = lstatSync(path);
      return [name, stat.mtimeMs, stat.isFile() ? sha256(readFileSync(path)) : null];
    });
}

describe("restored role evidence", () => {
  it("replays a copied reset and tail without a checkout, writes or syncs", async () => {
    const { approved, args, copy, reset } = fixture();
    const argv = args();
    const before = inventory(copy);
    const sync = vi.spyOn(durable, "fsyncDirectory");
    try {
      const result = await run(argv);
      expect(result.code, result.out).toBe(0);
      expect(result.report).toMatchObject({
        canApply: false,
        incomplete: true,
        verified: true,
        surviving: {
          ...approved,
          reduced: 1,
          reset,
          reminders: { coordinator: 2, quarantined: 0 },
          sourceReferences: { "questions.role": 1 },
        },
      });
      expect(result.out).not.toContain("PRIVATE TITLE");
      expect(result.out).not.toContain(COORDINATOR);
      expect(await run(argv)).toEqual(result);
      expect(sync).not.toHaveBeenCalled();
      expect(inventory(copy)).toEqual(before);
    } finally {
      sync.mockRestore();
    }
  });

  it("verifies a read-only canonical copy in a fresh CLI process", () => {
    const { args, copy } = fixture();
    renameSync(join(copy, "config.json"), join(copy, "coordination-kit.json"));
    renameSync(join(copy, "var"), join(copy, ".coordination-kit"));
    const argv = args();
    const before = inventory(copy);
    for (const name of readdirSync(copy, { recursive: true, encoding: "utf8" })) {
      const path = join(copy, name);
      chmodSync(path, lstatSync(path).isDirectory() ? 0o500 : 0o400);
    }
    chmodSync(copy, 0o500);
    const result = spawnSync(process.execPath, ["src/bin.ts", ...argv], {
      encoding: "utf8",
      env: { DELIVERY_KIT_ROOT: "/unavailable" },
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      apply: false,
      canApply: false,
      incomplete: true,
      verified: true,
    });
    expect(inventory(copy)).toEqual(before);
  });

  it("rechecks the actual tail on disk and rejects a lost batch", async () => {
    const { args, copy, journal } = fixture();
    const batches = join(journal, "batches");
    const verify = Store.prototype.verify;
    const spy = vi.spyOn(Store.prototype, "verify").mockImplementationOnce(function (this: Store) {
      const result = verify.call(this);
      renameSync(join(batches, readdirSync(batches)[0]!), join(copy, "detached"));
      return result;
    });
    try {
      expect((await run(args())).report).toMatchObject({
        blocker: "restore-head-mismatch",
        verified: false,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses local target files and invalid authority or checkpoint bytes", async () => {
    const { approved, args, restored } = fixture();
    const root = storePath(restored);
    const dir = join(restored.handoffsDir, target);
    mkdirSync(dir, { recursive: true });
    expect((await run(args())).report).toMatchObject({ blocker: "restore-target-occupied" });
    renameSync(dir, join(restored.handoffsDir, "elsewhere"));
    const checkpoint = join(root, "journal", `checkpoint-${approved.selection.id}.json`);
    writeFileSync(checkpoint, "{}");
    expect((await run(args())).report).toMatchObject({ blocker: "checkpoint-digest-mismatch" });
    writeFileSync(join(root, "source-fence.json"), "{}");
    expect((await run(args())).code).toBe(1);
  });

  it("refuses mismatched approval, registry, config, selection, head and destination evidence", async () => {
    const { approved, args, evidence } = fixture();
    const argv = args();
    writeFileSync(evidence, "{}", "utf8");
    expect((await run(argv)).report).toMatchObject({ blocker: "evidence-digest", verified: false });
    const zero = "0".repeat(64);
    for (const change of [
      { configDigest: zero },
      { registryRevision: 2 },
      { registryDigest: zero },
      { selection: { ...approved.selection, digest: zero } },
      { head: { ...approved.head, hash: zero } },
      { authorityDigest: zero },
      { targetAbsent: false },
      { publicRole: "other" },
      { routeDigest: zero },
      { schema: 2 },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(args({ ...approved, ...change }));
      expect(result.code).toBe(1);
      expect(result.report).toMatchObject({ canApply: false, incomplete: true, verified: false });
    }
  });

  it("refuses the origin, overlapping restores, links and nested target references", async () => {
    const { args, copy, root } = fixture(true);
    expect((await run(args())).report).toMatchObject({ blocker: "restore-target-history" });
    expect((await run(args(undefined, root))).report).toMatchObject({
      blocker: "restore-overlaps-origin",
    });
    const nested = join(root, "nested");
    cpSync(copy, nested, { recursive: true });
    expect((await run(args(undefined, nested))).report).toMatchObject({
      blocker: "restore-overlaps-origin",
    });
    const alias = join(root, "linked");
    symlinkSync(copy, alias);
    expect((await run(args(undefined, alias))).code).toBe(1);
  });

  it("refuses a published prepared batch without fsync or recovery", async () => {
    const { args, copy, journal } = fixture();
    const batches = join(journal, "batches");
    linkSync(join(batches, readdirSync(batches)[0]!), join(journal, ".prepare.json"));
    const before = inventory(copy);
    const sync = vi.spyOn(durable, "fsyncDirectory");
    try {
      expect((await run(args())).report).toMatchObject({
        blocker: "journal-prepared",
        verified: false,
      });
      expect(sync).not.toHaveBeenCalled();
      expect(inventory(copy)).toEqual(before);
    } finally {
      sync.mockRestore();
    }
  });

  it("keeps unsupported modes outside the CLI", async () => {
    for (const flags of [
      ["--prepare"],
      ["--apply"],
      ["--verify-restored", "/missing"],
      ["--dry-run", "--evidence", "x"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run([...command, ...flags])).code).toBe(2);
    }
  });
});
