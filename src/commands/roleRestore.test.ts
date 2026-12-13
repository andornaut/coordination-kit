import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { wakeText } from "../adapters/claude/wakeFile.ts";
import { main } from "../cli.ts";
import { appLayout, type Layout, loadLayout, roleKeys } from "../core/configuration/layout.ts";
import * as durable from "../core/files/durable.ts";
import * as lockModule from "../core/files/lock.ts";
import { holdLock } from "../core/files/lock.ts";
import { systemGit } from "../core/git.ts";
import { stateRootFixture, TEST_CONTEXT, writeFixtureJson } from "../core/testFixtures.ts";
import type { RegistryDraft, Transfer } from "../registry/schema.ts";
import { createRegistry, readRegistry, updateRegistry } from "../registry/store.ts";
import { reviewBriefKey, reviewResultsDir } from "../review/resultReceipt.ts";
import { closeRoleAdmissionV1, roleAdmissionLockIdV1, withRoleAdmissionV1 } from "../shared.ts";
import {
  inspectRoleWorkerV1,
  openRoleSuccessorV1,
  readRoleSuccessorRegistryV1,
  recoverRoleIdentity,
  runCheckoutRebindV1,
  runRoleCutoverV1,
  runRoleSuccessorV1,
  serveRoleClaudeChannelV1,
} from "../store.ts";
import { registry as serviceRegistry, withStore } from "../store/context.ts";
import { Store, storePath, storeRoot } from "../store/db.ts";
import { setPolicyHold } from "../store/decisions/policyHolds.ts";
import {
  answerQuestion,
  openQuestion,
  recordQuestionAnswer,
  setHold,
} from "../store/decisions/questions.ts";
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
import { readFileJournalFence } from "../store/files/journal.ts";
import { busEventId, CURSOR_FILE, LOG_FILE } from "../store/ingest.ts";
import { closeMessage, messageRow, readInbox, sendMessage } from "../store/messages/messages.ts";
import { derivedId } from "../store/messages/notices.ts";
import { claimedCodexWakeText } from "../store/messages/wake.ts";
import {
  type CutoverLease,
  type CutoverRequest,
  openRoleContinuation,
  selectRoleCutover,
} from "../store/roleCutover.ts";
import { openHandoff, recordSession } from "../store/sessions/handoffs.ts";
import { COORDINATOR, fakeCodex, GAME, storeFixture } from "../store/testStore.ts";
import {
  blockWork,
  finishWork,
  readyWork,
  recordEvidence,
  startWork,
} from "../store/work-records/work.ts";
import { commit, git, workFile } from "../work/testLive.ts";

const source = "game-coordinator";
const target = "app-coordinator";
const command = ["role", "rename", source, target];

function movableWorkspace() {
  const { base, layout, root } = storeFixture();
  const config = { ...layout.config };
  Reflect.deleteProperty(config, "games");
  renameSync(layout.varDir, join(root, ".coordination-kit"));
  renameSync(layout.configFile, join(root, "prior-config.json"));
  writeFixtureJson(join(root, "coordination-kit.json"), {
    ...config,
    apps: layout.config.apps,
    appStateDir: "games",
    appStateRoot: "var",
  });
  writeFileSync(join(root, ".gitignore"), "/var/\n/.coordination-kit/\n");
  const current = loadLayout(root);
  stateRootFixture(current);
  mkdirSync(join(base, "art-kit", ".worktrees", "coordinator"), { recursive: true });
  const bus = appLayout(current, GAME).busDir;
  mkdirSync(bus, { recursive: true });
  writeFileSync(join(bus, "events.jsonl"), "fixture\n");
  commit(root, "Fixture primary checkout", {});
  return { base, layout: current, root };
}

function fixture(
  occupied: boolean | "claudeRoles" | "move" = false,
  configure?: (layout: Layout, store: Store) => void,
) {
  const { base, layout, root } = occupied === "move" ? movableWorkspace() : storeFixture();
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
      exceptions: [],
      game: GAME,
      messageId: "review",
      recipient: source,
      slot: 1,
      wakePlan: [{ role: occupied === true ? target : source }],
      ...(occupied === "claudeRoles" ? { native: { claudeRoles: [target] } } : {}),
    },
  });
  configure?.(layout, next);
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
    registryRevision: readRegistry(layout).revision,
    routeDigest: digest(route),
    schema: 1,
    selection,
    storedRole: source,
    targetAbsent: true,
  };
  const copy = join(base, "copy");
  mkdirSync(copy);
  cpSync(layout.configFile, join(copy, relative(root, layout.configFile)));
  const state = join(copy, relative(root, layout.varDir));
  cpSync(layout.varDir, state, { recursive: true });
  // Following the copied external pointer would invalidate this test.
  writeFileSync(join(state, "work-protocol.json"), "{");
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

function mappingFixture() {
  const restored = fixture();
  const directory = join(restored.copy, "..", "plan");
  mkdirSync(directory);
  const path = join(directory, "role-mapping.json");
  const argv = restored.args();
  const prepare = [...argv, "--prepare-mapping", directory];
  const check = (pin = sha256(readFileSync(path))) => [
    ...argv,
    "--check-mapping",
    directory,
    "--expect-mapping",
    pin,
  ];
  return { ...restored, argv, directory, path, prepare, check };
}

describe("persisted role mapping", () => {
  it("rejects typed Claude history and reserved targets before publication", async () => {
    const { args, copy } = fixture("claudeRoles");
    const directory = join(copy, "..", "plan");
    mkdirSync(directory);
    const prepare = [...args(), "--prepare-mapping", directory];
    expect((await run(prepare)).report).toMatchObject({ blocker: "restore-target-history" });
    for (const reserved of ["game-coordinator", "delivery-kit"]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await run(["role", "rename", "other", reserved, ...prepare.slice(4)]);
      expect(result.report).toMatchObject({ blocker: "restore-target-reserved" });
    }
    expect(readdirSync(directory)).toEqual([]);
  });

  it("does not replace a racing file after the temporary bytes are synced", async () => {
    const { directory, path, prepare } = mappingFixture();
    const write = durable.writeDurable;
    const spy = vi.spyOn(durable, "writeDurable").mockImplementationOnce((file, data, options) => {
      write(file, data, {
        ...options,
        onStage(stage, temp) {
          options?.onStage?.(stage, temp);
          if (stage === "synced") {
            writeFileSync(path, "racer", { flag: "wx" });
          }
        },
      });
    });
    try {
      expect((await run(prepare)).report).toMatchObject({
        verified: false,
        blocker: "mapping-conflict",
      });
      expect(readFileSync(path, "utf8")).toBe("racer");
      expect(readdirSync(directory)).toEqual(["role-mapping.json"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("revalidates evidence after sync before publication", async () => {
    const { directory, evidence, prepare } = mappingFixture();
    const write = durable.writeDurable;
    const spy = vi.spyOn(durable, "writeDurable").mockImplementationOnce((file, data, options) => {
      write(file, data, {
        ...options,
        onStage(stage, temp) {
          if (stage === "synced") {
            writeFileSync(evidence, "{}");
          }
          options?.onStage?.(stage, temp);
        },
      });
    });
    try {
      expect((await run(prepare)).report).toMatchObject({
        verified: false,
        blocker: "evidence-digest",
      });
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("checks exact bytes without a write or sync and only prepares to recover an interrupted link", async () => {
    const { check, directory, path, prepare } = mappingFixture();
    expect((await run(prepare)).code).toBe(0);
    const pinned = check();
    const temp = join(directory, ".role-mapping.json.1.abcdef123456.tmp");
    const sync = vi.spyOn(durable, "fsyncDirectory");
    const write = vi.spyOn(durable, "writeDurable");
    try {
      expect((await run(pinned)).code).toBe(0);
      const bytes = readFileSync(path);
      writeFileSync(path, bytes.toString().replace("restored-audit", "restored-other"));
      expect((await run(pinned)).report).toMatchObject({ blocker: "mapping-conflict" });
      writeFileSync(path, bytes);
      linkSync(path, temp);
      const before = inventory(directory);
      expect((await run(pinned)).report).toMatchObject({ blocker: "mapping-conflict" });
      expect(inventory(directory)).toEqual(before);
      expect(sync).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      sync.mockRestore();
      write.mockRestore();
    }
    expect((await run(prepare)).code).toBe(0);
    expect(readdirSync(directory)).toEqual(["role-mapping.json"]);
    expect((await run(pinned)).code).toBe(0);
  });

  it.each([
    ["registry", "restore-evidence-mismatch"],
    ["tail", "restore-head-mismatch"],
    ["checkpoint", "checkpoint-digest-mismatch"],
  ])("rejects late %s changes during the final replay", async (change, blocker) => {
    const { approved, copy, directory, journal, prepare, restored } = mappingFixture();
    const verify = Store.prototype.verify;
    let count = 0;
    const spy = vi.spyOn(Store.prototype, "verify").mockImplementation(function (this: Store) {
      const result = verify.call(this);
      if (++count === 2) {
        if (change === "registry") {
          const registry = JSON.parse(readFileSync(restored.registryFile, "utf8")) as Record<
            string,
            unknown
          >;
          writeFileSync(restored.registryFile, JSON.stringify({ ...registry, revision: 2 }));
        } else if (change === "checkpoint") {
          writeFileSync(
            join(storePath(restored), "journal", `checkpoint-${approved.selection.id}.json`),
            "{}",
          );
        } else {
          const batches = join(journal, "batches");
          renameSync(join(batches, readdirSync(batches)[0]!), join(copy, "removed"));
        }
      }
      return result;
    });
    try {
      expect((await run(prepare)).report).toMatchObject({
        verified: false,
        blocker,
      });
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("projects a pinned restore under the public name across restart without enabling writes", async () => {
    const { check, copy, path, prepare } = mappingFixture();
    const before = inventory(copy);
    const result = await run(prepare);
    expect(result.code, result.out).toBe(0);
    const bytes = readFileSync(path);
    const audit = {
      activationBlockers: expect.arrayContaining([
        "registry-readers-unqualified",
        "writer-fence-unavailable",
        "app-consumers-unqualified",
      ]),
      obligations: { pendingQuestions: 1, role: target, wakeGuard: "blocked", openMessages: 0 },
      review: { recipient: target, state: "active" },
      projectionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    };
    expect(JSON.parse(bytes.toString())).toMatchObject({
      schema: 1,
      consumer: "restored-audit",
      canApply: false,
      audit,
      mapping: { storedRole: source, publicRole: target },
      fence: { reduced: 1, reminders: { coordinator: 2, quarantined: 0 } },
    });
    expect(bytes.toString()).not.toContain(COORDINATOR);
    expect(bytes.toString()).not.toContain("PRIVATE TITLE");
    expect(result.report).toMatchObject({
      mapping: { audit, mappingSha256: sha256(bytes), mode: "prepare" },
    });
    const stat = lstatSync(path);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await run(prepare)).toEqual(result);
    expect(lstatSync(path).ino).toBe(stat.ino);
    const checked = spawnSync(process.execPath, ["src/bin.ts", ...check()], {
      encoding: "utf8",
      env: {},
    });
    expect(checked.status, checked.stderr + checked.stdout).toBe(0);
    expect(JSON.parse(checked.stdout)).toMatchObject({
      mapping: { mode: "check", audit },
      canApply: false,
      apply: false,
      incomplete: true,
    });
    expect(inventory(copy)).toEqual(before);
  });

  it.each(["synced", "renamed"] as const)("recovers after interruption at %s", async (stage) => {
    const { check, path, prepare } = mappingFixture();
    const write = durable.writeDurable;
    const spy = vi.spyOn(durable, "writeDurable").mockImplementationOnce((file, data, options) => {
      write(file, data, {
        ...options,
        onStage(at, temp) {
          options?.onStage?.(at, temp);
          if (at === stage) {
            throw new Error("interrupt");
          }
        },
      });
    });
    try {
      expect((await run(prepare)).code).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(Boolean(lstatSync(path, { throwIfNoEntry: false }))).toBe(stage === "renamed");
    expect((await run(prepare)).code).toBe(0);
    expect((await run(check())).code).toBe(0);
  });

  it("rejects external recipients and changed route evidence even with a new evidence pin", async () => {
    const { approved, args, check, directory, path, prepare, restored } = mappingFixture();
    const route = { host: GAME, schema: 2, state: "held", targets: [] };
    writeFixtureJson(restored.routeFile, route);
    const legacy = args({ ...approved, routeDigest: digest(route) });
    expect((await run([...legacy, "--prepare-mapping", directory])).report).toMatchObject({
      blocker: "mapping-external-review-recipient",
    });
    expect(readdirSync(directory)).toEqual([]);
    const direct = { ...route, schema: 3, recipient: source, state: "active" };
    writeFixtureJson(restored.routeFile, direct);
    args();
    expect((await run(prepare)).code).toBe(0);
    const bytes = readFileSync(path);
    const changed = { ...direct, state: "held" };
    writeFixtureJson(restored.routeFile, changed);
    expect((await run(check())).report).toMatchObject({ blocker: "restore-evidence-mismatch" });
    const updated = args({ ...approved, routeDigest: digest(changed) });
    expect(
      (await run([...updated, "--check-mapping", directory, "--expect-mapping", sha256(bytes)]))
        .report,
    ).toMatchObject({ blocker: "mapping-pin-mismatch" });
    expect((await run([...updated, "--prepare-mapping", directory])).report).toMatchObject({
      blocker: "mapping-conflict",
    });
    expect(readFileSync(path)).toEqual(bytes);
  });

  it("rejects conflicting plans, altered consumers and unpinned activation", async () => {
    const { argv, check, copy, directory, path, prepare } = mappingFixture();
    const invalid = [
      ["--apply"],
      ["--check-mapping", directory],
      ["--expect-mapping", "0".repeat(64)],
      [
        "--prepare-mapping",
        directory,
        "--check-mapping",
        directory,
        "--expect-mapping",
        "0".repeat(64),
      ],
    ];
    for (const result of await Promise.all(invalid.map((options) => run([...argv, ...options])))) {
      expect(result.code).toBe(2);
    }
    expect((await run([...argv, "--prepare-mapping", copy])).report).toMatchObject({
      blocker: "mapping-directory-overlap",
    });
    expect((await run(prepare)).code).toBe(0);
    const pinned = check();
    expect((await run(check("0".repeat(64)))).report).toMatchObject({
      blocker: "mapping-pin-mismatch",
    });
    const tampered = readFileSync(path, "utf8").replace("restored-audit", "runtime");
    writeFileSync(path, tampered);
    for (const result of await Promise.all([pinned, check(), prepare].map(run))) {
      expect(result.report).toMatchObject({ verified: false, canApply: false });
      expect(readFileSync(path, "utf8")).toBe(tampered);
    }
  });
});

describe("restored audit consumer", () => {
  it("recovers caller and harness scope under a pinned public name, with unchanged app expansion", async () => {
    const { copy, directory, evidence, journal, path, prepare } = mappingFixture();
    expect((await run(prepare)).code).toBe(0);
    const input = {
      schema: 1 as const,
      consumer: "restored-audit" as const,
      directory: copy,
      planDirectory: directory,
      evidence,
      evidenceSha256: sha256(readFileSync(evidence)),
      mappingSha256: sha256(readFileSync(path)),
      storedRole: source,
      publicRole: target,
    };
    const before = inventory(copy);
    expect(() =>
      recoverRoleIdentity({ ...input, consumer: "runtime" as "restored-audit" }),
    ).toThrow("mapping-consumer");
    expect(() => recoverRoleIdentity({ ...input, schema: 2 as 1 })).toThrow("mapping-consumer");
    expect(() =>
      recoverRoleIdentity({
        ...input,
        reports: { file: evidence, expected: input.evidenceSha256 },
      }),
    ).toThrow("reports-route-mismatch");
    const identity = recoverRoleIdentity(input);
    expect(identity).toMatchObject({
      schema: 1,
      consumer: "restored-audit",
      registryRevision: 1,
      canApply: false,
    });
    expect(identity.caller({ CLAUDE_CODE_SESSION_ID: COORDINATOR })).toEqual({
      storedRole: source,
      publicName: target,
    });
    expect(() => identity.caller({ CODEX_THREAD_ID: COORDINATOR })).toThrow("caller-unbound");
    expect(identity.select({ apps: [GAME], roles: [target] })).toEqual([
      `${GAME}/art`,
      `${GAME}/gameplay`,
      `${GAME}/tech`,
      source,
    ]);
    expect(identity.storedRole(target)).toBe(source);
    expect(identity.publicName(source)).toBe(target);
    expect(() => identity.select({ roles: [source] })).toThrow("mapping-retired-name");
    expect(() => identity.select({ roles: [target, target] })).toThrow();
    expect(() => identity.select({ apps: ["absent"] })).toThrow();
    expect(() => identity.publicName(target)).toThrow();
    expect(() => recoverRoleIdentity({ ...input, mappingSha256: "0".repeat(64) })).toThrow(
      "mapping-pin-mismatch",
    );
    expect(inventory(copy)).toEqual(before);
    const batches = join(journal, "batches");
    renameSync(join(batches, readdirSync(batches)[0]!), join(copy, "detached"));
    expect(() => recoverRoleIdentity(input)).toThrow("restore-head-mismatch");
  });

  it("binds legacy reports to the same host and evidence and preserves the worker parent guard", async () => {
    const { approved, args, copy, directory, evidence, path, restored } = mappingFixture();
    const route = { schema: 2, host: GAME, state: "active", targets: [`${GAME}/tech`] };
    writeFixtureJson(restored.routeFile, route);
    const argv = args({ ...approved, routeDigest: digest(route) });
    const file = join(copy, "..", "reports.json");
    const reports = {
      scheduledTicks: true,
      recipient: source,
      workerParents: [source, `${GAME}/tech`],
    };
    const value = {
      schema: 1,
      kind: "role-rename-reports",
      host: GAME,
      evidenceSha256: sha256(readFileSync(evidence)),
      reports,
    };
    const flags = (data: unknown) => {
      writeFixtureJson(file, data);
      return ["--reports-evidence", file, "--expect-reports", sha256(readFileSync(file))];
    };
    const prepare = [...argv, "--prepare-mapping", directory];
    expect((await run([...prepare, "--reports-evidence", file])).code).toBe(2);
    for (const wrong of [
      { host: "other" },
      { evidenceSha256: "0".repeat(64) },
      { schema: 2 },
      { reports: { ...reports, recipient: `${GAME}/art` } },
      { reports: { ...reports, workerParents: ["missing"] } },
      { reports: { ...reports, workerParents: [source, source] } },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run([...prepare, ...flags({ ...value, ...wrong })])).code).toBe(1);
    }
    expect(readdirSync(directory)).toEqual([]);
    const pins = flags(value);
    const link = join(copy, "..", "reports-link");
    symlinkSync(file, link);
    expect(
      (await run([...prepare, "--reports-evidence", link, "--expect-reports", pins[3]!])).report,
    ).toMatchObject({ blocker: "reports-location" });
    const result = await run([...prepare, ...pins]);
    expect(result.report).toMatchObject({
      verified: true,
      canApply: false,
      mapping: {
        audit: {
          review: {
            host: GAME,
            recipient: target,
            workerParents: [target, `${GAME}/tech`],
            reportsSha256: pins[3],
          },
        },
      },
    });
    const mappingSha256 = sha256(readFileSync(path));
    const check = [...argv, "--check-mapping", directory, "--expect-mapping", mappingSha256];
    expect((await run(check)).code).toBe(1);
    expect((await run([...check, ...pins])).code).toBe(0);
    const input = {
      schema: 1 as const,
      consumer: "restored-audit" as const,
      directory: copy,
      planDirectory: directory,
      evidence,
      evidenceSha256: value.evidenceSha256,
      mappingSha256,
      storedRole: source,
      publicRole: target,
      reports: { file, expected: pins[3]! },
    };
    expect(recoverRoleIdentity(input).storedRole(target)).toBe(source);
    const restarted = spawnSync(process.execPath, ["src/bin.ts", ...check, ...pins], {
      encoding: "utf8",
      env: {},
    });
    expect(restarted.status, restarted.stderr + restarted.stdout).toBe(0);
    const changed = flags({ ...value, reports: { ...reports, scheduledTicks: false } });
    expect(() => recoverRoleIdentity(input)).toThrow("reports-digest");
    expect((await run([...check, ...changed])).report).toMatchObject({
      blocker: "mapping-pin-mismatch",
    });
  });
});

function transferFixture(change?: (registry: RegistryDraft, store: Store) => void, move = false) {
  const sessions = new Map<
    string,
    { sessionAt: string; sessionHash: string; sessionSeq: number }
  >();
  const data = fixture(move ? "move" : false, (layout, store) => {
    const draft = durable.readJson(layout.registryFile) as RegistryDraft;
    draft.revision = 68;
    draft.harness = "codex";
    const roles = roleKeys(layout.config);
    for (const [index, role] of roles.entries()) {
      const nativeId = `00000000-0000-4000-8000-${String(700 + index).padStart(12, "0")}`;
      draft.roles[role] = {
        ownership: "active",
        phase: "active",
        worktree: ".",
        conversations: { codex: nativeId },
      };
      const session = recordSession(
        store,
        { role, nativeId },
        { cwd: ".", key: role, harness: "codex", version: "12.3.0" },
      );
      sessions.set(role, {
        sessionAt: session.at,
        sessionHash: session.hash,
        sessionSeq: session.seq,
      });
    }
    const prior = {
      checkpoint: "var/handoffs/prior.json",
      from: "claude",
      to: "codex",
      roles,
      marker: "prior",
      phase: "accepted",
    } satisfies Transfer;
    draft.transfers = [
      prior,
      ...["later-one", "later-two"].map((marker) => ({
        ...prior,
        marker,
        phase: "active-confirmed" as const,
        checkpoint: `var/handoffs/${marker}.json`,
      })),
    ];
    change?.(draft, store);
    writeFixtureJson(layout.registryFile, draft);
  });
  const argv = data.args();
  const directory = join(data.copy, "..", "plan");
  mkdirSync(directory);
  const path = join(directory, "role-mapping.json");
  const file = join(data.copy, "..", "supersession.json");
  const registry = readRegistry(data.restored);
  const prior = registry.transfers[0]!;
  const proof = {
    acceptedAt: "2026-10-01T00:00:00.000Z",
    authorities: prior.roles.map((role) => ({
      role,
      harness: "codex",
      roleDigest: digest(registry.roles[role]),
      ...sessions.get(role),
    })),
    checkpointAbsent: true,
    externalConsumers: [],
    externalHolds: [],
    journalHandoffAbsent: true,
    prior,
    registryRevision: registry.revision,
    reportsSha256: null,
    restoreSha256: sha256(readFileSync(data.evidence)),
    unknowns: [],
  };
  const pin = (changes: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}) => {
    const evidence = { ...proof, ...changes };
    writeFixtureJson(file, {
      schema: 1,
      action: "approve-transfer-supersession",
      decision: "q-ck-stale-transfer",
      evidence,
      evidenceSha256: digest(evidence),
      ...envelope,
    });
    return ["--supersession", file, "--expect-supersession", sha256(readFileSync(file))];
  };
  return {
    ...data,
    argv,
    directory,
    file,
    path,
    pin,
    prepare: [...argv, "--prepare-mapping", directory],
    proof,
    registry,
  };
}

describe("detached accepted transfer supersession", () => {
  it("qualifies one exact accepted transfer and leaves the original and both later confirmations intact", async () => {
    const { argv, copy, directory, evidence, file, path, pin, prepare, proof, registry, restored } =
      transferFixture();
    const before = inventory(copy);
    const inspection = await run([...argv, "--inspect-transfer", "prior"]);
    expect(inspection.report).toMatchObject({
      verified: true,
      canApply: false,
      transfer: {
        authorities: proof.authorities,
        marker: "prior",
        priorSha256: digest(proof.prior),
        registryRevision: 68,
      },
    });
    expect(inspection.out).not.toContain("00000000-0000-4000-8000-");
    expect((await run([...prepare, "--inspect-transfer", "prior"])).code).toBe(2);
    expect((await run([...argv, "--inspect-transfer", "later-one"])).code).toBe(1);
    const old = join(copy, "..", "old");
    mkdirSync(old);
    const ordinary = [...argv, "--prepare-mapping", old];
    const unchanged = await run(ordinary);
    expect(unchanged.report).toMatchObject({
      mapping: { audit: { activationBlockers: expect.arrayContaining(["handoff-open"]) } },
    });
    const flags = pin();
    const result = await run([...prepare, ...flags]);
    expect(result.code, result.out).toBe(0);
    expect(result.report).toMatchObject({
      verified: true,
      apply: false,
      canApply: false,
      incomplete: true,
      mapping: {
        audit: {
          activationBlockers: [
            "registry-readers-unqualified",
            "writer-fence-unavailable",
            "app-consumers-unqualified",
          ],
          supersession: {
            schema: 1,
            marker: "prior",
            registryRevision: 68,
            authorityCount: 10,
            decision: "q-ck-stale-transfer",
            approvalSha256: flags[3],
            evidenceSha256: digest(proof),
            priorSha256: digest(proof.prior),
          },
          obligations: { pendingQuestions: 1, wakeGuard: "blocked" },
        },
      },
    });
    expect(await run([...prepare, ...flags])).toEqual(result);
    const mappingSha256 = sha256(readFileSync(path));
    const check = [...argv, "--check-mapping", directory, "--expect-mapping", mappingSha256];
    expect((await run(check)).code).toBe(1);
    const restart = spawnSync(process.execPath, ["src/bin.ts", ...check, ...flags], {
      encoding: "utf8",
      env: {},
    });
    expect(restart.status, restart.stdout + restart.stderr).toBe(0);
    const input = {
      schema: 1 as const,
      consumer: "restored-audit" as const,
      directory: copy,
      evidence,
      evidenceSha256: proof.restoreSha256,
      planDirectory: directory,
      mappingSha256,
      storedRole: source,
      publicRole: target,
      supersession: { file, expected: flags[3]! },
    };
    expect(recoverRoleIdentity(input).storedRole(target)).toBe(source);
    expect(await run(ordinary)).toEqual(unchanged);
    expect(readRegistry(restored)).toEqual(registry);
    expect(inventory(copy)).toEqual(before);
    writeFileSync(file, "{}");
    expect(() => recoverRoleIdentity(input)).toThrow("supersession-digest");
    expect((await run([...check, ...flags])).code).toBe(1);
    expect(sha256(readFileSync(path))).toBe(mappingSha256);
  });

  it("binds the reports extract and rejects changed approval during publication", async () => {
    const { approved, args, copy, directory, evidence, file, pin, restored } = transferFixture();
    const route = { schema: 2, host: GAME, state: "active", targets: [`${GAME}/tech`] };
    writeFixtureJson(restored.routeFile, route);
    const base = args({ ...approved, routeDigest: digest(route) });
    const restoreSha256 = sha256(readFileSync(evidence));
    const reportsFile = join(copy, "..", "reports.json");
    writeFixtureJson(reportsFile, {
      schema: 1,
      kind: "role-rename-reports",
      host: GAME,
      evidenceSha256: restoreSha256,
      reports: { recipient: source, scheduledTicks: true, workerParents: [source] },
    });
    const reportsSha256 = sha256(readFileSync(reportsFile));
    const prepare = [
      ...base,
      "--prepare-mapping",
      directory,
      "--reports-evidence",
      reportsFile,
      "--expect-reports",
      reportsSha256,
    ];
    expect((await run([...prepare, ...pin({ restoreSha256 })])).report).toMatchObject({
      blocker: "supersession-evidence",
    });
    const flags = pin({ restoreSha256, reportsSha256 });
    const write = durable.writeDurable;
    const spy = vi.spyOn(durable, "writeDurable").mockImplementationOnce((path, data, options) => {
      write(path, data, {
        ...options,
        onStage(stage, temp) {
          if (stage === "synced") {
            writeFileSync(file, "{}");
          }
          options?.onStage?.(stage, temp);
        },
      });
    });
    try {
      expect((await run([...prepare, ...flags])).report).toMatchObject({
        blocker: "supersession-digest",
      });
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(
      (await run([...prepare, ...pin({ restoreSha256, reportsSha256 })])).report,
    ).toMatchObject({ verified: true, canApply: false });
  });

  it("requires exact approval, prior entry, revision, authorities and empty external clearance", async () => {
    const { argv, directory, pin, prepare, proof, restored } = transferFixture();
    expect((await run([...argv, ...pin()])).code).toBe(2);
    expect((await run([...prepare, ...pin().slice(0, 2)])).code).toBe(2);
    for (const changes of [
      { registryRevision: 67 },
      { restoreSha256: "0".repeat(64) },
      { prior: { ...proof.prior, checkpoint: "different" } },
      { authorities: proof.authorities.slice(1) },
      { authorities: proof.authorities.toReversed() },
      { externalHolds: ["hold"] },
      { externalConsumers: ["reader"] },
      { unknowns: ["missing"] },
      { acceptedAt: "2026-11-25T12:00:00.000Z" },
      { checkpointAbsent: false },
      { journalHandoffAbsent: false },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run([...prepare, ...pin(changes)])).code).toBe(1);
    }
    for (const envelope of [
      { schema: 2 },
      { action: "apply" },
      { decision: "" },
      { evidenceSha256: "0".repeat(64) },
      { extra: true },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run([...prepare, ...pin({}, envelope)])).code).toBe(1);
    }
    mkdirSync(restored.handoffsDir, { recursive: true });
    writeFileSync(join(restored.root, proof.prior.checkpoint), "pending");
    expect((await run([...prepare, ...pin()])).report).toMatchObject({
      blocker: "supersession-checkpoint-present",
    });
    expect(readdirSync(directory)).toEqual([]);
  });

  it.each([
    "hold",
    "consumer",
    "overlap",
    "duplicate",
    "missing-session",
    "ambiguous",
    "matching-handoff",
    "pending-approval",
    "operation",
    "active",
    "held",
    "handoff",
    "traversal",
  ])("refuses %s on any member", async (change) => {
    const { directory, pin, prepare } = transferFixture((draft, store) => {
      const role = `${GAME}/tech`;
      const record = draft.roles[role]!;
      const actor = { role, nativeId: record.conversations.codex! };
      const prior = draft.transfers[0]!;
      if (change === "hold") {
        setHold(store, actor, { scope: "role", id: "blocked", reason: "hold" });
      }
      if (change === "consumer") {
        record.activation = { marker: prior.marker };
      }
      if (change === "overlap") {
        draft.transfers[1]!.phase = "source-held";
      }
      if (change === "duplicate") {
        draft.transfers[1]!.marker = prior.marker;
      }
      if (change === "ambiguous") {
        record.conversations.codex = draft.roles[`${GAME}/art`]!.conversations.codex!;
      }
      if (change === "matching-handoff") {
        openHandoff(store, actor, {
          id: prior.marker,
          to: "claude",
          roles: [{ role, from: "codex" }],
        });
      }
      if (change === "pending-approval") {
        openQuestion(store, actor, { id: "q-ck-stale-transfer", title: "Pending" });
      }
      if (change === "operation") {
        draft.operations[GAME] = { busOwner: role, activation: { marker: prior.marker } };
      }
      if (change === "missing-session") {
        record.conversations.codex = COORDINATOR;
      }
      if (change === "active") {
        prior.phase = "active-confirmed";
      }
      if (change === "held") {
        record.phase = "held";
      }
      if (change === "handoff") {
        openHandoff(store, actor, { id: "other", to: "claude", roles: [{ role, from: "codex" }] });
      }
      if (change === "traversal") {
        prior.checkpoint = "../outside";
      }
    });
    expect((await run([...prepare, ...pin()])).report).toMatchObject({
      verified: false,
      canApply: false,
    });
    expect(readdirSync(directory)).toEqual([]);
  });
});

function unresolvedFixture(change?: (registry: RegistryDraft, store: Store) => void, move = false) {
  const data = transferFixture(change, move);
  const { authorities, prior, registryRevision, reportsSha256, restoreSha256 } = data.proof;
  const carry = (
    changes: Record<string, unknown> = {},
    action = "approve-unresolved-transfer-carry-forward",
  ) => {
    const evidence = {
      acceptedAt: null,
      historicalClearance: "unknown",
      currentHolds: [],
      currentConsumers: [],
      currentUnknowns: [],
      authorities,
      prior,
      registryRevision,
      restoreSha256,
      reportsSha256,
      checkpointAbsent: true,
      journalHandoffAbsent: true,
      ...changes,
    };
    writeFixtureJson(data.file, {
      schema: 1,
      action,
      decision: "q-current-carry",
      evidence,
      evidenceSha256: digest(evidence),
    });
    return [
      "--carry-forward",
      data.file,
      "--expect-carry-forward",
      sha256(readFileSync(data.file)),
    ];
  };
  return { ...data, carry };
}

describe("explicit unresolved transfer carry-forward", () => {
  it("keeps unknown history explicit and never infers approval or clears current guards", async () => {
    const { argv, carry, directory, path, pin, prepare } = unresolvedFixture();
    expect((await run([...prepare, ...pin(), ...carry()])).code).toBe(2);
    expect((await run([...prepare, ...carry({}, "approve-transfer-supersession")])).code).toBe(1);
    for (const mismatch of [
      { acceptedAt: "2026-01-01T00:00:00.000Z" },
      { historicalClearance: "clear" },
      { currentUnknowns: ["owner"] },
      { currentHolds: ["hold"] },
      { currentConsumers: ["runner"] },
      { registryRevision: 67 },
      { authorities: [] },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run([...prepare, ...carry(mismatch)])).code).toBe(1);
    }
    expect(readdirSync(directory)).toEqual([]);
    const flags = carry();
    const result = await run([...prepare, ...flags]);
    expect(result.report).toMatchObject({
      canApply: false,
      incomplete: true,
      mapping: {
        audit: {
          activationBlockers: [
            "registry-readers-unqualified",
            "writer-fence-unavailable",
            "app-consumers-unqualified",
          ],
          unresolvedTransfer: {
            kind: "unresolved-accepted-transfer",
            marker: "prior",
            phase: "accepted",
            authorityCount: 10,
            acceptedAt: null,
            historicalClearance: "unknown",
          },
        },
      },
    });
    expect(result.out).not.toContain("accepted-transfer-supersession");
    const check = [
      ...argv,
      "--check-mapping",
      directory,
      "--expect-mapping",
      sha256(readFileSync(path)),
    ];
    const restart = spawnSync(process.execPath, ["src/bin.ts", ...check, ...flags], {
      encoding: "utf8",
      env: {},
    });
    expect(restart.status, restart.stdout + restart.stderr).toBe(0);
    expect((await run([...check, ...pin()])).code).toBe(1);
  });

  it("still refuses a current hold or stale authority", async () => {
    const { carry, prepare } = unresolvedFixture((draft, store) => {
      const actor = { role: source, nativeId: draft.roles[source]!.conversations.codex! };
      setHold(store, actor, { scope: "role", id: "current-hold", reason: "Hold" });
    });
    expect((await run([...prepare, ...carry()])).report).toMatchObject({
      blocker: "supersession-hold",
    });
  });
});

async function selectorFixture(
  mode: "carry" | "none" | "unapproved" | "move" = "carry",
  clearQuestion = false,
  dual?: "distinct" | "same" | "launcher",
  appWorktree?: string,
) {
  const existing = { id: "prior-msg", body: "Original", intent: "queue" as const, to: source };
  const configure = (draft: RegistryDraft, store: Store) => {
    if (dual) {
      draft.roles[source]!.conversations.claude =
        dual === "same" ? draft.roles[source]!.conversations.codex! : COORDINATOR;
    }
    if (dual === "launcher") {
      draft.roles[source]!.branch = "coordinator";
      draft.roles[source]!.activation = { marker: "current", checkpoint: "var/current.md" };
      draft.operations[GAME] = { busOwner: source, activation: { marker: "current" } };
    }
    if (mode === "move") {
      draft.roles["art-kit"]!.worktree = "../art-kit/.worktrees/coordinator";
      draft.transfers[0]!.checkpoint = "var/handoffs/game-dev/old.md";
      draft.transfers[1]!.checkpoint = "var/handoffs/game-dev/handoff-current.json";
      draft.roles[source]!.activation = { marker: "local-check", checkpoint: "var/local-check.md" };
    }
    if (mode === "none") {
      draft.transfers = draft.transfers.slice(1);
    }
    if (appWorktree !== undefined) {
      draft.roles[`${GAME}/tech`]!.worktree = appWorktree;
    }
    const actor = { role: source, nativeId: draft.roles[source]!.conversations.codex! };
    startWork(store, actor, {
      ref: { repository: "coordination-kit", id: "ck-0157" },
      parent: null,
      owner: source,
    });
    setHold(store, actor, { scope: "work:ck-0157", id: "independent", reason: "Pending review" });
    if (clearQuestion) {
      answerQuestion("", store, actor, "q1", { by: source, text: "Fixture", work: "ck-0157" });
    }
    sendMessage(store, actor, existing);
  };
  const data = unresolvedFixture(configure, mode === "move");
  const { approved, copy, directory, evidence, file, path, prepare, registry, root } = data;
  const flags = mode === "carry" || mode === "move" ? data.carry() : [];
  const prepared = await run([...prepare, ...flags]);
  expect(prepared.report).toMatchObject({
    verified: true,
    canApply: false,
    mapping: {
      audit: {
        obligations: {
          activeHolds: 1,
          openWork: 1,
          openMessages: 1,
          pendingQuestions: clearQuestion ? 0 : 1,
          wakeGuard: clearQuestion ? "clear" : "blocked",
          role: target,
        },
      },
    },
    surviving: { reminders: { coordinator: 2, quarantined: 0 }, reduced: 1 },
  });
  const recovery = {
    schema: 1 as const,
    consumer: "restored-audit" as const,
    directory: copy,
    evidence,
    evidenceSha256: data.proof.restoreSha256,
    planDirectory: directory,
    mappingSha256: sha256(readFileSync(path)),
    storedRole: source,
    publicRole: target,
    ...(flags.length ? { carryForward: { file, expected: flags[3]! } } : {}),
  };
  const layout = loadLayout(root);

  const consumers = {
    appCoordinator: digest("coordinator"),
    coordinationKit: digest("coordination"),
    deliveryKit: digest("delivery"),
  };
  const binding = {
    consumers,
    registryRevision: registry.revision,
    mappingSha256: recovery.mappingSha256,
    registryDigest: approved.registryDigest,
    authorityDigest: approved.authorityDigest,
  };
  const epoch = "00000000-0000-4000-8000-000000000111";
  const gate = join(copy, "..", "control");
  mkdirSync(gate);
  const lockFile = join(gate, "control.lock");
  writeFileSync(lockFile, "");
  writeFileSync(join(gate, "admission.lock"), "");
  const admission = join(gate, "admission.json");
  writeFixtureJson(admission, {
    consumers,
    epoch: "00000000-0000-4000-8000-000000000110",
    lockId: roleAdmissionLockIdV1(gate),
    phase: "open",
    schema: 1,
  });
  const predecessorFile = join(gate, "predecessor.json");
  cpSync(admission, predecessorFile);
  const predecessor = { file: predecessorFile, expected: sha256(readFileSync(predecessorFile)) };
  const { admissionSha256 } = closeRoleAdmissionV1({
    directory: gate,
    epoch,
    openSha256: sha256(readFileSync(admission)),
  });
  const drainFile = join(copy, "..", "drain.json");
  const record = {
    ...binding,
    action: "hold-role-cutover",
    admissionSha256,
    admission: "held",
    epoch,
    evidenceSha256: digest("synthetic owner custody"),
    externalEffects: "drained",
    head: approved.head,
    inFlight: 0,
    lockFile,
    nativeCustody: "drained",
    schema: 1,
    unknowns: [],
  };
  writeFixtureJson(drainFile, record);
  const drain = { file: drainFile, expected: sha256(readFileSync(drainFile)) };
  const approval = {
    ...binding,
    drainSha256: drain.expected,
    schema: 1,
    action: "approve-role-cutover",
    decision: "q-select",
    id: epoch,
    head: approved.head,
    selection: approved.selection,
    storedRole: source,
    publicRole: target,
  };
  const approvalFile = join(copy, "..", "cutover.json");
  writeFixtureJson(approvalFile, approval);
  const request: CutoverRequest = {
    schema: 1,
    drain,
    lockFile,
    root,
    plan: recovery,
    approval: { file: approvalFile, expected: sha256(readFileSync(approvalFile)) },
  };
  const drained = {
    ...binding,
    epoch,
    drainSha256: drain.expected,
    schema: 1 as const,
    phase: "drained" as const,
    approvalSha256: request.approval.expected,
    unknowns: [],
  };
  const active = {
    ...drained,
    registryRevision: registry.revision + 1,
    phase: "selected" as const,
  };
  const select = (lease: CutoverLease = { current: () => drained }) =>
    selectRoleCutover(TEST_CONTEXT, lease, request);
  const open = (lease: CutoverLease = { current: () => active }) =>
    openRoleContinuation(TEST_CONTEXT, lease, request);
  return {
    active,
    approval,
    predecessor,
    gate,
    drained,
    existing,
    layout,
    open,
    registry,
    request,
    select,
    approved,
    record,
  };
}

it("requires separate disposition for unresolved transfers only", async () => {
  const blocked = await selectorFixture("unapproved");
  expect(() => blocked.select()).toThrow("cutover-handoff-open");
  expect(readRegistry(blocked.layout)).toEqual(blocked.registry);
  const clean = await selectorFixture("none");
  clean.select();
  const opened = clean.open();
  expect(opened.store.verify().head).toEqual(clean.approved.head);
  opened.store.close();
});

it("fences old writers and restarts on a separate tail with stored actors", async () => {
  const {
    approved,
    existing,
    layout,
    open: reopen,
    registry,
    select: seal,
  } = await selectorFixture();
  const original = storePath(layout);
  const stale = Store.forLayout(TEST_CONTEXT, layout);
  const prefix = stale.events();
  const projection = stale.index.replayDigest();
  const bytes = inventory(original).filter((row) => row[2] !== null);
  const actor = { nativeId: registry.roles[source]!.conversations.codex!, role: source };
  const env = { CODEX_THREAD_ID: actor.nativeId };

  const publish = durable.writeJsonDurable;
  function interrupt(phase: string) {
    const spy = vi.spyOn(durable, "writeJsonDurable").mockImplementation((path, value, options) => {
      publish(path, value, options);
      if (path === layout.registryFile && (value as { phase: string }).phase === phase) {
        throw new Error("interrupted");
      }
    });
    try {
      expect(() => seal()).toThrow("interrupted");
    } finally {
      spy.mockRestore();
    }
  }
  interrupt("pending");
  expect(() => stale.refresh()).toThrow("cutover-reader-required");
  expect((await run(["--root", layout.root, "question", "list"])).code).toBe(1);
  const pending = durable.readJson(layout.registryFile) as Record<string, unknown>;
  writeFixtureJson(layout.registryFile, { ...pending, mappingSha256: digest("other") });
  expect(() => seal()).toThrow("cutover-registry");
  expect(readFileJournalFence(tailPath(original, approved.selection))).toBeUndefined();
  writeFixtureJson(layout.registryFile, pending);
  expect(() => reopen()).toThrow();
  expect(() => readRegistry(layout)).toThrow();
  expect(() => updateRegistry(TEST_CONTEXT.clock, layout, 68, () => {})).toThrow();
  expect(() => openQuestion(stale, actor, { id: "pending", title: "Denied" })).toThrow();
  // Stop after the journal fence and before selecting the successor.
  const write = vi.spyOn(durable, "writeJsonDurable").mockImplementation((path, value, options) => {
    if (path === layout.registryFile) {
      throw new Error("interrupted after fence");
    }
    publish(path, value, options);
  });
  try {
    expect(() => seal()).toThrow("interrupted after fence");
  } finally {
    write.mockRestore();
  }
  expect(readFileJournalFence(tailPath(original, approved.selection))).toBeDefined();
  expect(() => reopen()).toThrow();
  expect(() => openQuestion(stale, actor, { id: "stale", title: "Denied" })).toThrow();
  expect(() => readRegistry(layout)).toThrow();
  interrupt("selected");
  expect(seal()).toMatchObject({ phase: "selected", registryRevision: 69 });
  expect(() => readRegistry(layout)).toThrow();
  expect(() => updateRegistry(TEST_CONTEXT.clock, layout, 68, () => {})).toThrow();
  expect(() => Store.forLayout(TEST_CONTEXT, layout)).toThrow();
  expect(() => sendMessage(stale, actor, { ...existing, id: "stale" })).toThrow();
  stale.close();
  const { identity, store } = reopen();
  expect(store.events()).toEqual(prefix);
  expect(store.index.replayDigest()).toBe(projection);
  expect(store.verify().head).toEqual(approved.head);
  expect(identity.caller(env)).toEqual({ publicName: target, storedRole: source });
  expect(() => identity.storedRole(source)).toThrow("mapping-retired-name");
  expect(() => sendMessage(store, actor, { ...existing, id: "public", to: target })).toThrow(
    "cutover-public-reference",
  );
  const message = { ...existing, id: "next-msg", to: identity.storedRole(target) };
  expect(sendMessage(store, actor, message).duplicate).toBe(false);
  const head = store.verify().head;
  expect(head.seq).toBe(approved.head.seq + 1);
  store.close();

  const restarted = reopen();
  expect(restarted.store.verify().head).toEqual(head);
  expect(restarted.store.events().slice(0, prefix.length)).toEqual(prefix);
  expect(restarted.store.eventAt(head.seq)).toMatchObject({
    actor,
    prevHash: approved.head.hash,
    payload: { to: source },
  });
  expect(sendMessage(restarted.store, actor, message).duplicate).toBe(true);
  const inbox = readInbox(restarted.store, actor);
  expect(inbox.messages.map((item) => item.id).sort()).toEqual(["next-msg", "prior-msg"]);
  const after = restarted.store.verify().head;
  restarted.store.close();
  const final = reopen();
  expect(final.store.verify().head).toEqual(after);
  expect(final.store.index.get("questions", ["q1"])?.state).toBe("pending");
  expect(final.store.index.get("holds", ["independent"])?.state).toBe("active");
  expect(final.store.compactedEventSequences().size).toBe(1);
  final.store.close();
  expect(durable.readJson(layout.registryFile)).toMatchObject({
    schema: 2,
    phase: "selected",
    revision: 69,
    registry,
  });
  expect(inventory(original)).toEqual(expect.arrayContaining(bytes));
});

it("refuses stale drain, approval, consumer adoption, source revision and head before pending", async () => {
  const { active, approval, drained, layout, registry, request, select } = await selectorFixture();
  const before = inventory(layout.varDir);
  for (const patch of [
    { unknowns: ["queue"] },
    { phase: active.phase },
    { registryRevision: 67 },
    { consumers: { ...drained.consumers, deliveryKit: digest("stale") } },
  ]) {
    expect(() => select({ current: () => ({ ...drained, ...patch }) })).toThrow("cutover-lease");
  }
  expect(inventory(layout.varDir)).toEqual(before);
  writeFixtureJson(request.approval.file, { ...approval, decision: "q-current-carry" });
  const reused = sha256(readFileSync(request.approval.file));
  expect(() =>
    selectRoleCutover(
      TEST_CONTEXT,
      { current: () => ({ ...drained, approvalSha256: reused }) },
      { ...request, approval: { ...request.approval, expected: reused } },
    ),
  ).toThrow("cutover-separate-approval");
  writeFixtureJson(request.approval.file, { ...approval, decision: "other" });
  expect(() => select()).toThrow("cutover-digest");
  writeFixtureJson(request.approval.file, approval);
  const store = Store.forLayout(TEST_CONTEXT, layout);
  openQuestion(
    store,
    { role: source, nativeId: registry.roles[source]!.conversations.codex! },
    { id: "later", title: "Changed" },
  );
  store.close();
  expect(() => select()).toThrow("checkpoint-source-head-changed");
  expect(readRegistry(layout)).toEqual(registry);
  updateRegistry(TEST_CONTEXT.clock, layout, 68, () => {});
  expect(() => select()).toThrow("cutover-registry");
});

it("leaves a prepared source untouched and refuses a missing selected batch directory", async () => {
  const { approval, approved, layout, open, select } = await selectorFixture();
  const root = storePath(layout);
  const journal = join(tailPath(root, approved.selection), "journal");
  const batches = join(journal, "batches");
  const intent = join(journal, ".prepare.json");
  linkSync(join(batches, readdirSync(batches)[0]!), intent);
  const before = inventory(layout.varDir);
  expect(() => select()).toThrow("journal-prepared");
  expect(inventory(layout.varDir)).toEqual(before);
  renameSync(intent, join(layout.root, "set-aside"));
  select();
  const successor = join(root, `successor-${approval.id}`);
  const selected = join(successor, "journal", "batches");
  renameSync(selected, `${selected}-lost`);
  expect(() => open()).toThrow("cutover-successor");
  expect(() => select()).toThrow("cutover-successor");
  expect(lstatSync(selected, { throwIfNoEntry: false })).toBeUndefined();
});

it("loses the lease before selection and rejects a preopened writer after revocation", async () => {
  const { active, drained, layout, open, registry, select } = await selectorFixture();
  const current = () =>
    (durable.readJson(layout.registryFile) as { phase?: string }).phase === "pending"
      ? { ...drained, unknowns: ["reader"] }
      : drained;
  expect(() => select({ current })).toThrow("cutover-lease");
  expect(() => open()).toThrow("cutover-selector");
  expect(() => readRegistry(layout)).toThrow();
  select();
  let revoked = false;
  const { store } = open({ current: () => (revoked ? { ...active, unknowns: ["lost"] } : active) });
  revoked = true;
  expect(() =>
    openQuestion(
      store,
      { role: source, nativeId: registry.roles[source]!.conversations.codex! },
      { id: "later", title: "Changed" },
    ),
  ).toThrow("cutover-lease");
  store.close();
  const fresh = open();
  expect(fresh.store.index.get("questions", ["later"])).toBeUndefined();
  fresh.store.close();
});

async function commandFixture() {
  const data = await selectorFixture();
  const { active, registry, request } = data;
  const native = registry.roles[source]!.conversations.codex!;
  const actor = { role: source, nativeId: native };
  const lease = { current: () => active };
  async function invoke(
    args: string[],
    options: {
      env?: NodeJS.ProcessEnv;
      lease?: CutoverLease;
      root?: string;
      legacy?: boolean;
    } = {},
  ) {
    let out = "",
      err = "";
    const code = await main(
      {
        cwd: request.root,
        env: options.env ?? { CODEX_THREAD_ID: native },
        out: (s) => (out += s),
        err: (s) => (err += s),
      },
      [
        ...(options.root === "" ? [] : ["--coordinator-root", options.root ?? request.root]),
        ...args,
      ],
      options.legacy ? undefined : { request, lease: options.lease ?? lease },
    );
    return { code, out, err, result: out ? (JSON.parse(out) as unknown) : null };
  }
  return { ...data, actor, invoke };
}
it("dispatches selected CLI reads over both generations without delivery or role substitution in text", async () => {
  const { actor, invoke, layout, open, registry, select } = await commandFixture();
  select();
  const { store } = open();
  const original = `Keep ${source} in prose`;
  openQuestion(store, actor, { id: "q-decision", title: original });
  answerQuestion("", store, actor, "q-decision", { by: source, text: original, work: "ck-0157" });
  recordQuestionAnswer("", store, actor, "q-decision");
  setPolicyHold(store, { layout, registry }, actor, {
    id: "policy-stop",
    scope: `role:${source}`,
    approval: "q-example",
    reason: original,
  });
  sendMessage(store, actor, { id: "after", to: source, intent: "queue", body: original });
  const head = store.verify().head;
  store.close();
  const before = inventory(layout.varDir);
  const roles = ["--role", target];
  const peek = await invoke(["msg", "inbox", "--peek"]);
  expect(peek).toMatchObject({
    code: 0,
    result: {
      count: 2,
      role: target,
      unread: [
        { id: "prior-msg", from: target, to: target },
        { id: "after", from: target, to: target },
      ],
    },
  });
  expect(await invoke(["msg", "inbox", "--peek"])).toEqual(peek);
  const status = await invoke(["msg", "status", "after"]);
  expect(status).toMatchObject({
    code: 0,
    result: { message: { from: target, to: target, state: "sent" } },
  });
  expect(status.out).not.toContain(original);
  expect(await invoke(["question", "list", ...roles, "--state", "pending"])).toMatchObject({
    code: 0,
    result: { questions: [{ id: "q1", role: target }] },
  });
  expect(await invoke(["question", "list", "--state", "answered"])).toMatchObject({
    code: 0,
    result: { questions: [{ title: original, role: target, answer: { by: target } }] },
  });
  expect(await invoke(["decision", "list", ...roles, "--work", "ck-0157"])).toMatchObject({
    code: 0,
    result: { decisions: [{ role: target, by: target, text: original }] },
  });
  expect(await invoke(["hold", "list", ...roles])).toMatchObject({
    code: 0,
    result: {
      holds: [
        { id: "independent", role: target },
        {
          id: "policy-stop",
          role: target,
          scope: `role:${target}`,
          reason: original,
          policy: { issuer: target, target: { role: target } },
        },
      ],
    },
  });
  expect(inventory(layout.varDir)).toEqual(before);
  const restarted = open();
  expect(restarted.store.verify().head).toEqual(head);
  expect(restarted.store.index.get("questions", ["q-decision"])?.role).toBe(source);
  restarted.store.close();
});

it("preserves message service results across selection except for typed role names", async () => {
  const { invoke, select } = await commandFixture();
  const peek = ["msg", "inbox", "--peek"];
  const status = ["msg", "status", "prior-msg"];
  const previousInbox = await invoke(peek, { legacy: true });
  const previousStatus = await invoke(status, { legacy: true });
  expect(previousInbox.code).toBe(0);
  expect(previousStatus.code).toBe(0);
  const { unread, ...inbox } = previousInbox.result as { unread: [object] };
  const { message, ...metadata } = previousStatus.result as { message: object };
  select();
  expect((await invoke(peek)).result).toEqual({
    ...inbox,
    role: target,
    unread: [{ ...unread[0], from: target, to: target }],
  });
  expect((await invoke(status)).result).toEqual({
    ...metadata,
    message: { ...message, from: target, to: target },
  });
});

it("routes selected inbox reads by public address, repository default and legacy native ID", async () => {
  const { actor, invoke, layout, registry, select } = await commandFixture();
  select();
  const before = inventory(layout.varDir);
  const peek = ["msg", "inbox", "--peek"];
  const explicit = await invoke([...peek, "--role", target], { env: {} });
  expect(explicit).toMatchObject({
    code: 0,
    result: { role: target, count: 1, unread: [{ id: "prior-msg", from: target, to: target }] },
  });
  expect(await invoke(["inbox", "--peek", "--role", target], { env: {} })).toMatchObject({
    code: 2,
    out: "",
    err: expect.stringContaining("usage: coordination-kit COMMAND"),
  });
  const config = (role: string) =>
    systemGit({})(layout.root, ["config", "--local", "coordination-kit.role", role]);
  config(target);
  expect(await invoke(peek, { env: {} })).toEqual(explicit);
  const other = Object.keys(registry.roles).find((name) => name !== source)!;
  expect(await invoke([...peek, "--role", other])).toMatchObject({
    code: 0,
    result: { role: other, count: 0 },
  });
  config(other);
  expect(await invoke([...peek, "--native-id", actor.nativeId], { env: {} })).toEqual(explicit);
  expect(await invoke([...peek, "--role", source])).toMatchObject({
    code: 1,
    out: "",
    err: expect.stringContaining("mapping-retired-name"),
  });
  config(source);
  expect(await invoke(peek)).toMatchObject({
    code: 1,
    out: "",
    err: expect.stringContaining("mapping-retired-name"),
  });
  expect(inventory(layout.varDir)).toEqual(before);
});

it("denies unsupported selected paths, mismatched roots, stale leases and unbound callers before output", async () => {
  const { active, invoke, layout, request, select } = await commandFixture();
  select();
  const before = inventory(layout.varDir);
  for (const refusal of await Promise.all(
    [
      ["msg", "inbox"],
      ["msg", "inbox", "--role", target],
      ["msg", "status", "prior-msg", "--include-body"],
      ["msg", "send", "--to", target, "--body", "unavailable"],
      ["session", "start"],
      ["hold", "release", "independent"],
      ["msg", "history"],
    ].map((args) => invoke(args)),
  )) {
    expect(refusal).toMatchObject({
      code: 1,
      out: "",
      err: expect.stringContaining("cutover-command-unsupported"),
    });
  }
  const read = ["question", "list"];
  expect(await invoke([...read, "--role", source])).toMatchObject({
    code: 1,
    out: "",
    err: expect.stringContaining("mapping-retired-name"),
  });
  expect(await invoke([...read, "--role", "unknown-role"])).toMatchObject({ code: 1, out: "" });
  expect(await invoke([...read, "--state", "wrong"])).toMatchObject({ code: 2, out: "" });
  expect(await invoke(["msg", "inbox", "--peek"], { env: {} })).toMatchObject({
    code: 1,
    out: "",
    err: expect.stringContaining("caller-unidentified"),
  });
  for (const refusal of await Promise.all(
    ["", request.plan.directory].map((root) => invoke(read, { root })),
  )) {
    expect(refusal).toMatchObject({
      code: 1,
      out: "",
      err: expect.stringContaining("cutover-root"),
    });
  }
  expect(await invoke(read, { legacy: true })).toMatchObject({ code: 1, out: "" });
  let revoked = false;
  const refresh = Store.prototype.refresh;
  const spy = vi.spyOn(Store.prototype, "refresh").mockImplementation(function (this: Store) {
    revoked = true;
    refresh.call(this);
  });
  try {
    expect(
      await invoke(read, {
        lease: { current: () => (revoked ? { ...active, unknowns: ["lost"] } : active) },
      }),
    ).toMatchObject({ code: 1, out: "", err: expect.stringContaining("cutover-lease") });
  } finally {
    spy.mockRestore();
  }
  expect(inventory(layout.varDir)).toEqual(before);
});

it("binds one selected registry and read-only store to the versioned generation", async () => {
  const { active, drained, invoke, layout, registry, request, select } = await commandFixture();
  const read = ["question", "list", "--role", target];
  expect(await invoke(read)).toMatchObject({ code: 1, out: "" });
  select();
  const before = inventory(layout.varDir);
  for (const witness of [
    drained,
    { ...active, schema: 2 },
    { ...active, schema: undefined },
    { ...active, registryRevision: 68 },
  ]) {
    expect(() =>
      openRoleContinuation(
        TEST_CONTEXT,
        { current: () => witness } as CutoverLease,
        request,
        "inspect",
      ),
    ).toThrow("cutover-lease");
  }
  let revoked = false;
  const generation = openRoleContinuation(
    TEST_CONTEXT,
    { current: () => (revoked ? { ...active, unknowns: ["expired"] } : active) },
    request,
    "inspect",
  );
  const context = { ...TEST_CONTEXT, generation, layout: generation.layout };
  try {
    expect(serviceRegistry(context)).toEqual({ ...registry, revision: 69 });
    expect(serviceRegistry(context).roles[target]).toBeUndefined();
    await expect(
      withStore(context, (store) => store.head(), { createMissing: false }),
    ).resolves.toEqual(generation.store.head());
    await expect(withStore(context, () => true)).rejects.toThrow("cutover-command-unsupported");
    await expect(
      withStore(context, (store) => store.transaction(() => true), { createMissing: false }),
    ).rejects.toThrow("store-read-only");
    await expect(
      withStore({ ...context, layout: loadLayout(request.plan.directory) }, () => true, {
        createMissing: false,
      }),
    ).rejects.toThrow("cutover-root");
    revoked = true;
    expect(() => serviceRegistry(context)).toThrow("cutover-lease");
    await expect(withStore(context, () => true, { createMissing: false })).rejects.toThrow(
      "cutover-lease",
    );
  } finally {
    generation.store.close();
  }
  expect(inventory(layout.varDir)).toEqual(before);
});

it("withholds a result if another append overtakes the command snapshot", async () => {
  const { actor, invoke, open, select } = await commandFixture();
  select();
  const writer = open();
  const refresh = Store.prototype.refresh;
  const spy = vi.spyOn(Store.prototype, "refresh").mockImplementationOnce(function (this: Store) {
    openQuestion(writer.store, actor, { id: "q-race", title: "Changed" });
    refresh.call(this);
  });
  try {
    expect(await invoke(["question", "list"])).toMatchObject({
      code: 1,
      err: expect.stringContaining("cutover-read-changed"),
      out: "",
    });
  } finally {
    spy.mockRestore();
    writer.store.close();
  }
  expect(await invoke(["question", "list"])).toMatchObject({
    code: 0,
    result: { questions: [{ id: "q1" }, { id: "q-race", role: target }] },
  });
});

it("reopens the selected reader in a fresh dispatcher and keeps process activation unavailable", async () => {
  const { active, actor, layout, request, select } = await commandFixture();
  select();
  const before = inventory(layout.varDir);
  const args = ["--root", request.root, "msg", "inbox", "--peek"];
  const env = { CODEX_THREAD_ID: actor.nativeId };
  const restart = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { readFileSync } from "node:fs";
        import { main } from "./src/cli.ts";
        const { active, args, request } = JSON.parse(readFileSync(0, "utf8"));
        const io = {
          cwd: process.cwd(),
          env: process.env,
          err: (text) => process.stderr.write(text),
          out: (text) => process.stdout.write(text),
        };
        process.exitCode = await main(io, args, { request, lease: { current: () => active } });
      `,
    ],
    { encoding: "utf8", env, input: JSON.stringify({ active, args, request }) },
  );
  expect(restart.status, restart.stderr).toBe(0);
  expect(JSON.parse(restart.stdout)).toMatchObject({
    role: target,
    count: 1,
    unread: [{ id: "prior-msg", to: target }],
  });
  const denied = spawnSync(
    process.execPath,
    ["src/bin.ts", "--root", request.root, "question", "list"],
    { encoding: "utf8", env },
  );
  expect(denied.status, denied.stderr).toBe(1);
  expect(denied.stdout).toBe("");
  expect(denied.stderr).toContain("cutover-reader-required");
  expect(inventory(layout.varDir)).toEqual(before);
});

it("refuses a prepared continuation without recovery or fsync", async () => {
  const { actor, approval, invoke, layout, open, select } = await commandFixture();
  select();
  const { store } = open();
  openQuestion(store, actor, { id: "q-after", title: "After" });
  store.close();
  const journal = join(storePath(layout), `successor-${approval.id}`, "journal");
  const batches = join(journal, "batches");
  linkSync(join(batches, readdirSync(batches)[0]!), join(journal, ".prepare.json"));
  const before = inventory(layout.varDir);
  const sync = vi.spyOn(durable, "fsyncDirectory");
  try {
    expect(await invoke(["question", "list"])).toMatchObject({
      code: 1,
      out: "",
      err: expect.stringContaining("journal-prepared"),
    });
    expect(sync).not.toHaveBeenCalled();
  } finally {
    sync.mockRestore();
  }
  expect(inventory(layout.varDir)).toEqual(before);
});

describe("owner-controlled role cutover v1", () => {
  it("selects and verifies through the consumer entry in separate processes", async () => {
    const { active, approved, drained, request } = await selectorFixture();
    const entry = existsSync("dist/store.js")
      ? "@andornaut/coordination-kit/build/store"
      : "./src/store.ts";
    function invoke(current: CutoverLease["current"], kind: "select" | "verify") {
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import { readFileSync } from "node:fs";
        const { entry, request, witness, kind } = JSON.parse(readFileSync(0, "utf8"));
        const { runRoleCutoverV1 } = await import(entry);
        const result = await runRoleCutoverV1({ current: () => witness }, request, { kind });
        process.stdout.write(JSON.stringify(result));
      `,
        ],
        {
          env: {},
          encoding: "utf8",
          input: JSON.stringify({ entry, request, witness: current(), kind }),
        },
      );
      expect(child.status, child.stderr).toBe(0);
      return JSON.parse(child.stdout) as { selectorSha256: string };
    }
    const selected = invoke(() => drained, "select");
    expect(invoke(() => active, "verify")).toMatchObject({
      head: approved.head,
      selectorSha256: selected.selectorSha256,
    });
  });

  it("serializes calls and resumes a pending selection only under the original epoch", async () => {
    const { active, approved, drained, layout, registry, request } = await selectorFixture();
    const select = { kind: "select" } as const;
    const owner = { current: () => drained };
    const held = holdLock(request.lockFile, { readOnly: true });
    try {
      await expect(runRoleCutoverV1(owner, request, select)).rejects.toThrow("held");
    } finally {
      held.release();
    }
    expect(readRegistry(layout)).toEqual(registry);
    const interrupt = {
      current: () =>
        (durable.readJson(layout.registryFile) as { phase?: string }).phase === "pending"
          ? { ...drained, unknowns: ["external hold lost"] }
          : drained,
    };
    await expect(runRoleCutoverV1(interrupt, request, select)).rejects.toThrow("cutover-lease");
    expect(durable.readJson(layout.registryFile)).toMatchObject({
      phase: "pending",
      registry,
      drainSha256: drained.drainSha256,
    });
    await expect(
      runRoleCutoverV1({ current: () => ({ ...drained, epoch: target }) }, request, select),
    ).rejects.toThrow("cutover-lease");
    const selected = await runRoleCutoverV1(owner, request, select);
    expect(selected).toMatchObject({
      kind: "select",
      schema: 1,
      phase: "selected",
      epoch: drained.epoch,
      registryRevision: 69,
      sourceHead: approved.head,
      drainSha256: drained.drainSha256,
    });
    expect(await runRoleCutoverV1(owner, request, select)).toEqual(selected);
    await expect(runRoleCutoverV1(owner, request, { kind: "verify" })).rejects.toThrow(
      "cutover-lease",
    );
    const before = inventory(layout.varDir);
    const current = () => active;
    expect(await runRoleCutoverV1({ current }, request, { kind: "verify" })).toMatchObject({
      kind: "verify",
      selectorSha256: selected.selectorSha256,
      head: approved.head,
    });
    const peek = await runRoleCutoverV1({ current }, request, {
      kind: "read",
      argv: ["msg", "inbox", "--peek", "--role", target],
    });
    expect(peek).toMatchObject({
      kind: "read",
      head: approved.head,
      result: { role: target, unread: [{ id: "prior-msg", to: target }] },
    });
    expect(
      await runRoleCutoverV1({ current }, request, {
        kind: "read",
        argv: ["question", "list", "--role", target],
      }),
    ).toMatchObject({ result: { questions: [{ id: "q1", role: target }] } });
    for (const refusal of await Promise.all(
      [
        ["msg", "inbox"],
        ["msg", "send"],
        ["msg", "status", "prior-msg", "--include-body"],
        ["session", "start"],
        ["--help"],
      ].map((argv) =>
        runRoleCutoverV1({ current }, request, { kind: "read", argv }).catch(
          (error: unknown) => error,
        ),
      ),
    )) {
      expect(refusal).toMatchObject({ code: "cutover-command-unsupported" });
    }
    expect(inventory(layout.varDir)).toEqual(before);
  });

  it("rejects unknown custody, stale owner pins, unsupported schema and replaced lock before publication", async () => {
    const { approval, drained, layout, record, request } = await selectorFixture();
    const before = inventory(layout.varDir);
    const select = { kind: "select" } as const;
    const owner = { current: () => drained };
    await expect(
      runRoleCutoverV1(owner, { ...request, schema: 2 } as unknown as CutoverRequest, select),
    ).rejects.toThrow("cutover-schema");
    await expect(
      runRoleCutoverV1(
        { current: () => ({ ...drained, unknowns: ["native custody"] }) },
        request,
        select,
      ),
    ).rejects.toThrow("cutover-lease");
    await expect(
      runRoleCutoverV1(
        { current: () => ({ ...drained, drainSha256: digest("stale") }) },
        request,
        select,
      ),
    ).rejects.toThrow("cutover-lease");

    writeFixtureJson(request.drain.file, { ...record, nativeCustody: "unknown" });
    await expect(runRoleCutoverV1(owner, request, select)).rejects.toThrow("drain-digest");
    const drainSha256 = sha256(readFileSync(request.drain.file));
    writeFixtureJson(request.approval.file, { ...approval, drainSha256 });
    const approvalSha256 = sha256(readFileSync(request.approval.file));
    await expect(
      runRoleCutoverV1(
        { current: () => ({ ...drained, drainSha256, approvalSha256 }) },
        {
          ...request,
          drain: { ...request.drain, expected: drainSha256 },
          approval: { ...request.approval, expected: approvalSha256 },
        },
        select,
      ),
    ).rejects.toThrow("cutover-drain");
    async function rejectReplacement(replacement: Partial<typeof record>) {
      const changed = { ...record, ...replacement };
      writeFixtureJson(request.drain.file, changed);
      const newDrain = sha256(readFileSync(request.drain.file));
      writeFixtureJson(request.approval.file, {
        ...approval,
        consumers: changed.consumers,
        drainSha256: newDrain,
      });
      const newApproval = sha256(readFileSync(request.approval.file));
      await expect(
        runRoleCutoverV1(
          {
            current: () => ({
              ...drained,
              consumers: changed.consumers,
              drainSha256: newDrain,
              approvalSha256: newApproval,
            }),
          },
          {
            ...request,
            drain: { ...request.drain, expected: newDrain },
            approval: { ...request.approval, expected: newApproval },
          },
          select,
        ),
      ).rejects.toThrow("cutover-admission");
    }
    await rejectReplacement({ admissionSha256: digest("another hold") });
    await rejectReplacement({
      consumers: { ...record.consumers, deliveryKit: digest("another build") },
    });
    writeFixtureJson(request.drain.file, record);
    writeFixtureJson(request.approval.file, approval);
    const swapped = {
      current() {
        renameSync(request.lockFile, `${request.lockFile}.old`);
        writeFileSync(request.lockFile, "");
        return drained;
      },
    };
    await expect(runRoleCutoverV1(swapped, request, select)).rejects.toThrow(
      "role-admission-refused",
    );
    expect(inventory(layout.varDir)).toEqual(before);
  });

  it("keeps the owner hold through lost publication and reads a later stored append on restart", async () => {
    const { active, drained, layout, open, registry, request } = await selectorFixture();
    const current = () =>
      (durable.readJson(layout.registryFile) as { phase?: string }).phase === "selected"
        ? { ...drained, unknowns: ["lost"] }
        : drained;
    await expect(runRoleCutoverV1({ current }, request, { kind: "select" })).rejects.toThrow(
      "cutover-lease",
    );
    expect(durable.readJson(layout.registryFile)).toMatchObject({ phase: "selected" });
    await runRoleCutoverV1({ current: () => drained }, request, { kind: "select" });
    const { store } = open();
    openQuestion(
      store,
      { role: source, nativeId: registry.roles[source]!.conversations.codex! },
      { id: "q-restart", title: "After" },
    );
    const head = store.verify().head;
    store.close();
    expect(
      await runRoleCutoverV1({ current: () => active }, request, { kind: "verify" }),
    ).toMatchObject({ head });
    expect(
      await runRoleCutoverV1({ current: () => active }, request, {
        kind: "read",
        argv: ["question", "list", "--role", target],
      }),
    ).toMatchObject({
      head,
      result: { questions: [{ id: "q1" }, { id: "q-restart", role: target }] },
    });
  });
});

async function successorFixture({
  appWorktree,
  clearQuestion = false,
  decision = "q-replace",
  dual,
}: {
  appWorktree?: string;
  clearQuestion?: boolean;
  decision?: string;
  dual?: "distinct" | "same" | "launcher";
} = {}) {
  const { active, approval, drained, gate, layout, open, predecessor, registry, request } =
    await selectorFixture("carry", clearQuestion, dual, appWorktree);
  const selected = await runRoleCutoverV1({ current: () => drained }, request, { kind: "select" });
  const consumers = {
    appCoordinator: digest("app2"),
    coordinationKit: digest("ck2"),
    deliveryKit: digest("dk2"),
  };
  const epoch = "00000000-0000-4000-8000-000000000112";
  const file = join(gate, "replacement.json");
  const record = {
    schema: 1,
    action: "open-role-successor",
    decision,
    consumers,
    epoch,
    previousOpenSha256: predecessor.expected,
    selection: approval.selection,
    selected,
    evidenceSha256: digest("owner verification"),
    unknowns: [],
  };
  function prepare(value = record) {
    writeFixtureJson(file, value);
    const expected = sha256(readFileSync(file));
    const input = {
      schema: 1 as const,
      cutover: request,
      predecessor,
      approval: { file, expected },
    };
    const witness = {
      consumers: value.consumers,
      epoch: value.epoch,
      replacementSha256: expected,
      schema: 1 as const,
      selected: active,
      unknowns: [],
    };
    const opening = { current: () => ({ ...witness, phase: "opening" as const }) };
    const provider = { current: () => ({ ...witness, phase: "open" as const }) };
    const activate = () => openRoleSuccessorV1(opening, input);
    return { activate, input, opening, provider };
  }
  const prepared = prepare();
  const start = () => {
    const receipt = prepared.activate();
    const binding = {
      directory: gate,
      epoch,
      openSha256: receipt.openSha256,
      consumer: "coordinationKit" as const,
      buildSha256: consumers.coordinationKit,
    };
    const invoke = (...args: string[]) =>
      runRoleSuccessorV1(prepared.provider, prepared.input, binding, args);
    return { binding, invoke, receipt };
  };
  return { ...prepared, gate, record, prepare, start, active, request, registry, layout, open };
}

describe("successor admission and dispatcher", () => {
  it("projects public launcher bindings from the admitted replay before native startup", async () => {
    const { input, layout, provider, record, registry, start } = await successorFixture({
      dual: "launcher",
    });
    const { binding, invoke } = start();
    const app = {
      ...binding,
      consumer: "appCoordinator" as const,
      buildSha256: record.consumers.appCoordinator,
    };
    const entry = "@andornaut/coordination-kit/build/store";
    const read: typeof readRoleSuccessorRegistryV1 = existsSync("dist/store.js")
      ? (await import(entry)).readRoleSuccessorRegistryV1
      : readRoleSuccessorRegistryV1;
    const project = (revision: number | null) =>
      withRoleAdmissionV1(app, () => read(provider, input, binding, revision));
    const selector = readFileSync(layout.registryFile);
    const before = inventory(layout.varDir);
    const initial = await project(null);
    expect(initial).toMatchObject({
      schema: 1,
      revision: 69,
      harness: "codex",
      host: registry.host,
      epoch: binding.epoch,
      openSha256: binding.openSha256,
      selectorSha256: digest(JSON.parse(selector.toString())),
      operations: { [GAME]: { busOwner: target, activation: { marker: "current" } } },
      roles: {
        [target]: {
          ...registry.roles[source],
          publicName: target,
          storedRole: source,
          effectiveHarness: "codex",
          conversation: registry.roles[source]!.conversations.codex,
        },
        [`${GAME}/tech`]: { publicName: `${GAME}/tech`, storedRole: `${GAME}/tech` },
      },
    });
    expect(Object.hasOwn(initial.roles, source)).toBe(false);
    expect(initial.roles[target]).not.toHaveProperty("harness");
    expect(join(layout.handoffsDir, initial.roles[target]!.storedRole, "current.md")).toBe(
      join(layout.handoffsDir, source, "current.md"),
    );
    expect(initial).not.toHaveProperty("transfers");
    expect(await project(69)).toEqual(initial);
    expect(inventory(layout.varDir)).toEqual(before);
    const selected = await invoke(
      "harness",
      "select",
      "--role",
      target,
      "--expected-revision",
      "69",
      "--harness",
      "claude",
    );
    expect(selected.code, selected.stderr).toBe(0);
    const after = inventory(layout.varDir);
    await expect(project(69)).rejects.toThrow("successor-registry-revision");
    const current = await project(70);
    expect(current.roles[target]).toEqual({
      ...initial.roles[target],
      harness: "claude",
      effectiveHarness: "claude",
      conversation: COORDINATOR,
    });
    expect(current).toMatchObject({
      revision: 70,
      selectorSha256: initial.selectorSha256,
      epoch: initial.epoch,
      openSha256: initial.openSha256,
    });
    expect(await project(null)).toEqual(current);
    expect(readFileSync(layout.registryFile)).toEqual(selector);
    expect(inventory(layout.varDir)).toEqual(after);
  });

  it("refuses mismatched registry reader pins, unknown custody and closed admission", async () => {
    const { input, provider, start } = await successorFixture();
    const { binding } = start();
    const read = (pin: typeof binding) => readRoleSuccessorRegistryV1(provider, input, pin, null);
    await expect(read({ ...binding, buildSha256: digest("old") })).rejects.toThrow(
      "role-admission",
    );
    await expect(read({ ...binding, openSha256: digest("old") })).rejects.toThrow("role-admission");
    await expect(
      readRoleSuccessorRegistryV1(
        provider,
        input,
        { ...binding, consumer: "appCoordinator" },
        null,
      ),
    ).rejects.toThrow("replacement-consumer");
    const unknown = { current: () => ({ ...provider.current(), unknowns: ["owner"] }) };
    await expect(readRoleSuccessorRegistryV1(unknown, input, binding, null)).rejects.toThrow(
      "replacement-lease",
    );
    closeRoleAdmissionV1({ ...binding, epoch: "00000000-0000-4000-8000-000000000998" });
    await expect(read(binding)).rejects.toThrow("role-admission");
  });

  it("withholds registry projection if publication loses the replayed snapshot", async () => {
    const { input, open, provider, registry, start } = await successorFixture();
    const { binding } = start();
    const writer = open();
    const actor = { role: source, nativeId: registry.roles[source]!.conversations.codex! };
    const refresh = Store.prototype.refresh;
    const spy = vi
      .spyOn(Store.prototype, "refresh")
      .mockImplementationOnce(refresh)
      .mockImplementationOnce(function (this: Store) {
        openQuestion(writer.store, actor, { id: "q-race", title: "Changed" });
        refresh.call(this);
      });
    try {
      await expect(readRoleSuccessorRegistryV1(provider, input, binding, 69)).rejects.toThrow(
        "cutover-read-changed",
      );
    } finally {
      spy.mockRestore();
      writer.store.close();
    }
  });

  it("rejects an explicit native ID shared by both harnesses", async () => {
    const { registry, start } = await successorFixture({ dual: "same" });
    const { invoke } = start();
    const native = registry.roles[source]!.conversations.codex!;
    expect(await invoke("session", "start", "--native-id", native)).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("caller-ambiguous"),
    });
    expect(
      await invoke(
        "harness",
        "select",
        "--role",
        target,
        "--expected-revision",
        "69",
        "--harness",
        "claude",
      ),
    ).toMatchObject({ code: 1, stdout: "" });
  });

  it("replays selected harness revisions and requires the newly effective target session", async () => {
    const { active, layout, registry, request, start } = await successorFixture({
      dual: "distinct",
    });
    const { binding, invoke } = start();
    const selector = readFileSync(layout.registryFile);
    const from = ["--native-id", registry.roles[source]!.conversations.codex!];
    const to = ["--native-id", COORDINATOR];
    const id = ["move"];
    const select = [
      "harness",
      "select",
      "--expected-revision",
      String(registry.revision + 1),
      "--harness",
      "claude",
      "--role",
      target,
    ];
    async function ok(...argv: string[]) {
      const result = await invoke(...argv);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as unknown;
    }
    async function refused(...argv: string[]) {
      expect(await invoke(...argv)).toMatchObject({ code: 1, stdout: "" });
    }
    await refused("session", "start");
    await refused("handoff", "open", ...id, "--scope", target, "--to", "claude", ...to);
    await refused("session", "start", ...to);
    await refused("session", "start", ...from, "--worker", "child");
    expect(await ok("session", "start", ...from)).toMatchObject({
      role: target,
      harness: "codex",
      registry: { revision: 69 },
    });
    await refused("handoff", "open", ...id, "--scope", source, "--to", "claude");
    expect(await ok("handoff", "open", ...id, "--scope", target, "--to", "claude")).toMatchObject({
      handoff: { scope: [target], roles: [{ role: target }] },
    });
    await refused(...select);
    await refused("handoff", "ready", ...id, ...to);
    await ok("handoff", "ready", ...id, ...from);
    await ok("handoff", "state", ...id, "prepared");
    await ok("handoff", "state", ...id, "sent");
    await refused(...select, "--role", "delivery-kit");
    const old = openRoleContinuation(
      TEST_CONTEXT,
      { current: () => active, openSha256: binding.openSha256 },
      request,
      "command",
    );
    try {
      expect(await ok(...select)).toMatchObject({
        revision: 70,
        roles: { [target]: { harness: "claude" } },
      });
      expect(() => old.readRegistry()).toThrow("cutover-registry-changed");
      expect(() =>
        old.store.transaction(() => {
          throw new Error("stale writer entered");
        }),
      ).toThrow("cutover-registry-changed");
    } finally {
      old.store.close();
    }
    expect(() =>
      openRoleContinuation(
        TEST_CONTEXT,
        { current: () => active, openSha256: digest("wrong") },
        request,
        "inspect",
      ),
    ).toThrow("cutover-registry-event");
    await refused(...select);
    await refused("session", "start", ...from);
    await refused("handoff", "active", ...id, ...to);
    expect(await ok("handoff", "show", ...id)).toMatchObject({
      holds: [{ role: target, state: "active" }],
    });
    expect(await ok("session", "start", ...to)).toMatchObject({
      role: target,
      harness: "claude",
      registry: { revision: 70 },
    });
    expect(await ok("handoff", "active", ...id, ...to)).toMatchObject({
      duplicate: false,
      wake: null,
    });
    expect(await ok("handoff", "active", ...id, ...to)).toMatchObject({ duplicate: true });
    await ok("handoff", "state", ...id, "completed");
    expect(await ok("handoff", "show", ...id)).toMatchObject({ handoff: { state: "completed" } });
    expect(await ok("hold", "list", "--role", target)).toMatchObject({
      holds: expect.arrayContaining([
        expect.objectContaining({ id: "independent", state: "active" }),
      ]),
    });
    await ok("handoff", "open", "cancel", "--scope", target, "--to", "codex");
    await ok("handoff", "ready", "cancel", ...to);
    expect(await ok("handoff", "state", "cancel", "cancelled")).toMatchObject({
      released: [target],
    });
    expect(
      await ok(
        "harness",
        "select",
        "--harness",
        "default",
        "--role",
        target,
        "--expected-revision",
        "70",
      ),
    ).toMatchObject({ revision: 71 });
    await refused("session", "start", ...to);
    expect(await ok("session", "start", ...from)).toMatchObject({
      role: target,
      harness: "codex",
      registry: { revision: 71 },
    });
    expect(readFileSync(layout.registryFile)).toEqual(selector);
  }, 15_000);

  it("opens only the approved replacement and retains the old stop across retries", async () => {
    const { active, gate, input, opening, prepare, record, request } = await successorFixture();
    const stop = join(gate, `closed-${input.predecessor.expected}.json`);
    const original = readFileSync(stop);
    const file = join(gate, "admission.json");
    const held = readFileSync(file);
    expect(() =>
      openRoleSuccessorV1(
        { current: () => ({ ...opening.current(), unknowns: ["native"] }) },
        input,
      ),
    ).toThrow("replacement-lease");
    expect(prepare({ ...record, epoch: "00000000-0000-4000-8000-000000000110" }).activate).toThrow(
      "role-admission-refused",
    );
    expect(prepare({ ...record, epoch: active.epoch }).activate).toThrow("role-admission-refused");
    expect(prepare({ ...record, decision: "q-current-carry" }).activate).toThrow(
      "replacement-approval",
    );
    expect(prepare({ ...record, decision: "q-select" }).activate).toThrow("replacement-approval");
    expect(
      prepare({ ...record, selected: { ...record.selected, selectorSha256: digest("other") } })
        .activate,
    ).toThrow("replacement-approval");
    expect(
      prepare({ ...record, selection: { ...record.selection, digest: digest("other") } }).activate,
    ).toThrow("replacement-approval");
    expect(readFileSync(file)).toEqual(held);
    const { activate } = prepare();
    const real = durable.writeJsonDurable;
    const crash = vi
      .spyOn(durable, "writeJsonDurable")
      .mockImplementation((path, value, options) => {
        if (path === file) {
          throw new Error("before publication");
        }
        real(path, value, options);
      });
    try {
      expect(activate).toThrow("before publication");
    } finally {
      crash.mockRestore();
    }
    expect(readFileSync(file)).toEqual(held);
    expect(
      prepare({ ...record, consumers: { ...record.consumers, deliveryKit: digest("changed") } })
        .activate,
    ).toThrow("role-admission-refused");
    const retry = prepare();
    const receipt = retry.activate();
    expect(retry.activate()).toEqual(receipt);
    expect(readFileSync(stop)).toEqual(original);
    await expect(
      runRoleCutoverV1({ current: () => active }, request, { kind: "verify" }),
    ).rejects.toThrow("role-admission-refused");
    expect(
      closeRoleAdmissionV1({
        directory: gate,
        epoch: "00000000-0000-4000-8000-000000000113",
        openSha256: receipt.openSha256,
      }),
    ).toMatchObject({ epoch: "00000000-0000-4000-8000-000000000113" });
    expect(retry.activate).toThrow("role-admission-refused");
  });

  it("rechecks custody after the durable intent and before opening", async () => {
    const { activate, gate, input, opening } = await successorFixture();
    const interrupted = {
      current: () => ({
        ...opening.current(),
        unknowns: existsSync(join(gate, `replacement-${input.predecessor.expected}.json`))
          ? ["lost"]
          : [],
      }),
    };
    expect(() => openRoleSuccessorV1(interrupted, input)).toThrow("replacement-lease");
    expect(durable.readJson(join(gate, "admission.json"))).toMatchObject({ phase: "held" });
    expect(activate().schema).toBe(1);
  });

  it("dispatches inbox collection, retention, completion and status after a process restart", async () => {
    const { input, provider, start } = await successorFixture();
    const { binding, invoke } = start();
    const role = ["--role", target];
    const peek = await invoke("msg", "inbox", "--peek", ...role);
    expect(peek.code, peek.stderr).toBe(0);
    expect(JSON.parse(peek.stdout)).toMatchObject({ count: 1, role: target });
    const inbox = await invoke("msg", "inbox", "--include-body", ...role);
    expect(inbox.code, inbox.stderr).toBe(0);
    expect(JSON.parse(inbox.stdout)).toMatchObject({
      role: target,
      delivered: 1,
      messages: [{ id: "prior-msg", from: target, to: target, body: "Original" }],
    });
    const retained = await invoke(
      "msg",
      "retain",
      "prior-msg",
      ...role,
      "--owner",
      target,
      "--reason",
      source,
      "--next-boundary",
      "review",
    );
    expect(retained.code, retained.stderr).toBe(0);
    expect(JSON.parse(retained.stdout)).toMatchObject({
      message: { retention: { owner: target, reason: source } },
    });
    const entry = existsSync("dist/store.js")
      ? "@andornaut/coordination-kit/build/store"
      : "./src/store.ts";
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
 import {readFileSync} from "node:fs";
 const {entry,input,binding,witness,args}=JSON.parse(readFileSync(0,"utf8"));
 const {runRoleSuccessorV1}=await import(entry);
 const result=await runRoleSuccessorV1({current:()=>witness},input,binding,args);
 process.stderr.write(result.stderr);
 process.stdout.write(result.stdout);
 process.exitCode=result.code;`,
      ],
      {
        env: {},
        encoding: "utf8",
        input: JSON.stringify({
          entry,
          input,
          binding,
          witness: provider.current(),
          args: ["msg", "done", "prior-msg", ...role],
        }),
      },
    );
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({
      duplicate: false,
      message: { state: "handled", to: target },
    });
    expect(JSON.parse((await invoke("msg", "done", "prior-msg", ...role)).stdout)).toMatchObject({
      duplicate: true,
    });
    expect(JSON.parse((await invoke("msg", "status", "prior-msg")).stdout)).toMatchObject({
      message: { state: "handled", to: target },
    });
  });

  it("dispatches selected work, question and hold mutations and replays exact role evidence", async () => {
    const { active, record, registry, request, start } = await successorFixture({
      appWorktree: `../${GAME}`,
      decision: "q-game-coordinator-1",
    });
    const { invoke } = start();
    const role = `${GAME}/tech`;
    const tech = ["--native-id", registry.roles[role]!.conversations.codex!];
    const owner = ["--native-id", registry.roles[source]!.conversations.codex!];
    const app = join(dirname(request.root), GAME);
    const appRoot = ["--repository-root", app];
    const appFile = "docs/work/app-0001.md";
    const workspaceFile = "docs/work/ck-0157.md";
    const evidence = `artifact:${source}/checked`;
    git(app, "init", "-q", "-b", "main");
    const sha = commit(app, "App fixture", {
      [appFile]: workFile("app-0001", "App work", "approved", { owner: role }),
    });
    commit(request.root, "Workspace fixture", {
      [workspaceFile]: workFile("ck-0157", "Workspace work", "approved", { owner: source }),
    });
    async function ok(...args: string[]) {
      const result = await invoke(...args);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    }

    expect(await ok("work", "start", "app-0001", ...appRoot, ...tech)).toMatchObject({
      owner: role,
      record: { owner: role, state: "started" },
      repository: GAME,
    });
    const workEvidence = [
      "work",
      "evidence",
      "app-0001",
      ...appRoot,
      ...tech,
      "--stage",
      "implemented",
      "--sha",
      sha,
      "--ref",
      evidence,
    ];
    await ok(...workEvidence);
    expect(await ok(...workEvidence)).toMatchObject({ duplicate: true });
    expect(
      await ok(
        "work",
        "block",
        "app-0001",
        ...appRoot,
        ...tech,
        "--owner",
        target,
        "--reason",
        evidence,
      ),
    ).toMatchObject({
      notice: { recipient: target },
      record: { block: { owner: target, reason: evidence } },
    });
    expect((await invoke("work", "unblock", "app-0001", ...appRoot, ...owner)).stderr).toContain(
      "not-owner",
    );
    expect(await ok("work", "show", "app-0001", ...appRoot)).toMatchObject({
      record: { block: { owner: target }, evidence: [{ ref: evidence, sha }] },
    });
    expect(await ok("status", "--scope", `role:${role}`)).toMatchObject({
      items: [{ id: "app-0001", owner: target, repository: GAME }],
    });
    expect(await ok("status", "--scope", `role:${target}`)).toMatchObject({
      activeHolds: [{ id: "independent", role: target }],
      items: [{ id: "ck-0157" }],
      repositories: [{ roles: expect.arrayContaining([target]) }],
    });
    expect(await ok("work", "show", "ck-0157")).toMatchObject({ owner: target });
    expect((await invoke("status", "--scope", `role:${source}`)).code).toBe(1);
    await ok("work", "unblock", "app-0001", ...appRoot, ...tech);
    expect(await ok("work", "ready", "app-0001", ...appRoot, ...tech)).toMatchObject({
      record: { state: "ready" },
    });
    commit(app, "Finish app fixture", {
      [appFile]: workFile("app-0001", "App work", "done", { owner: role }),
    });
    expect(await ok("work", "finish", "app-0001", ...appRoot, ...tech)).toMatchObject({
      record: { finishedStatus: "done", state: "finished" },
    });
    const blocked = await invoke(
      "question",
      "open",
      record.decision,
      "--title",
      evidence,
      ...owner,
    );
    expect(blocked).toMatchObject({
      code: 1,
      stderr: "coordination-kit: question-id-reserved\n",
      stdout: "",
    });
    expect(await ok("question", "open", "--title", evidence, ...owner)).toMatchObject({
      question: { id: "q-game-coordinator-2", role: target },
    });
    expect(
      await ok("question", "cancel", "q-game-coordinator-2", "--reason", evidence, ...owner),
    ).toMatchObject({
      question: { role: target, state: "cancelled" },
    });
    expect(
      await ok(
        "question",
        "open",
        "q-lifecycle",
        "--title",
        evidence,
        "--work",
        "ck-0157",
        ...owner,
      ),
    ).toMatchObject({
      question: { role: target, title: evidence },
    });
    const answer = ["question", "answer", "q-lifecycle", "--text", evidence, ...owner];
    expect(await ok(...answer)).toMatchObject({
      decision: { id: "ck-0157/D1", role: target, text: evidence },
      wake: { status: "guarded" },
      workFile: { status: "applied", written: true },
    });
    expect(await ok(...answer)).toMatchObject({ duplicate: true, workFile: { written: false } });
    expect(await ok("question", "project", "q-lifecycle", ...owner)).toMatchObject({
      workFile: { status: "applied", written: false },
    });
    expect(readFileSync(join(request.root, workspaceFile), "utf8")).toContain(
      `; answers q-lifecycle): ${evidence}`,
    );
    expect(git(request.root, "diff", "--cached", "--name-only")).toBe("");
    expect(
      await ok("hold", "set", "own-lifecycle", "--scope", "role", "--reason", evidence, ...owner),
    ).toMatchObject({
      hold: { role: target, reason: evidence },
    });
    expect(await ok("hold", "release", "own-lifecycle", ...owner)).toMatchObject({
      hold: { role: target, state: "released" },
    });
    expect(
      await ok(
        "hold",
        "policy-set",
        "policy-lifecycle",
        "--scope",
        `role:${target}`,
        "--reason",
        evidence,
        "--approval",
        evidence,
        ...owner,
      ),
    ).toMatchObject({
      hold: { policy: { approval: evidence, issuer: target }, scope: `role:${target}` },
    });
    expect(
      await ok("hold", "policy-release", "policy-lifecycle", "--approval", evidence, ...owner),
    ).toMatchObject({
      hold: { policy: { releaseApproval: evidence }, state: "released" },
    });
    const history = await ok("work", "history", "app-0001", ...appRoot);
    expect(history.events).toContainEqual(
      expect.objectContaining({
        kind: "work.blocked",
        payload: expect.objectContaining({ blockOwner: target, reason: evidence }),
      }),
    );

    const replay = openRoleContinuation(
      TEST_CONTEXT,
      { current: () => active },
      request,
      "inspect",
    );
    try {
      expect(replay.store.verify().head).toEqual(replay.store.head());
      expect(replay.store.index.get("questions", ["q-lifecycle"])).toMatchObject({
        role: source,
        state: "answered",
      });
      expect(replay.store.index.get("policy_holds", ["policy-lifecycle"])).toMatchObject({
        issuer: source,
        release_approval: evidence,
        scope: `role:${source}`,
      });
      expect(replay.store.events({ kinds: ["work.blocked"] })).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({ blockOwner: source, reason: evidence }),
        }),
      );
      expect(replay.store.events({ kinds: ["work.evidence"] })).toHaveLength(1);
    } finally {
      replay.store.close();
    }
  }, 15_000);

  it("blocks old pins, retired names, unsupported native actions and lost owner qualification", async () => {
    const { input, provider, start } = await successorFixture();
    const { binding, invoke } = start();
    const args = ["msg", "inbox", "--role", target];
    await expect(
      runRoleSuccessorV1(
        provider,
        input,
        {
          ...binding,
          openSha256: input.predecessor.expected,
          epoch: "00000000-0000-4000-8000-000000000110",
        },
        args,
      ),
    ).rejects.toThrow("role-admission-refused");
    await expect(
      runRoleSuccessorV1(provider, input, { ...binding, buildSha256: digest("wrong") }, args),
    ).rejects.toThrow("role-admission-refused");
    expect((await invoke("msg", "inbox", "--role", source)).code).toBe(1);
    expect((await invoke("msg", "send", "--to", target, "--body", "stop")).code).toBe(1);
    expect(
      (
        await runRoleSuccessorV1(
          { current: () => ({ ...provider.current(), unknowns: ["lost"] }) },
          input,
          binding,
          args,
        )
      ).code,
    ).toBe(1);
    expect(
      JSON.parse((await invoke("msg", "inbox", "--peek", "--role", target)).stdout),
    ).toMatchObject({ count: 1 });
  });
});

async function nativeFixture(clear = true, appWorktree?: string) {
  const data = await successorFixture({
    ...(appWorktree === undefined ? {} : { appWorktree }),
    clearQuestion: clear,
  });
  const { binding } = data.start();
  const route = {
    role: target,
    harness: "codex" as const,
    conversation: data.registry.roles[source]!.conversations.codex!,
  };
  const codex = fakeCodex(route.conversation);
  const witness = {
    schema: 1 as const,
    epoch: binding.epoch,
    openSha256: binding.openSha256,
    caller: route,
    recipient: route,
    stateRoot: storeRoot(loadLayout(data.input.cutover.root)),
    custody: "held" as const,
    unknowns: [] as string[],
  };
  const native = { current: () => witness, connect: async () => codex.client };
  const invoke = (...argv: string[]) =>
    runRoleSuccessorV1(data.provider, data.input, binding, argv, native);
  const id = "00000000-0000-4000-8000-000000000920";
  const send = ["msg", "send", id, "--to", target, "--body", "Fixture original"];
  return { ...data, binding, route, codex, witness, native, invoke, id, send };
}

describe("selected lifecycle wake custody", () => {
  it("wakes the qualified public recipient of a cross-repository work notice", async () => {
    const { binding, codex, input, open, provider, registry, request, route, witness } =
      await nativeFixture(true, `../${GAME}`);
    const role = `${GAME}/tech`;
    const caller = {
      role,
      conversation: registry.roles[role]!.conversations.codex!,
      harness: "codex" as const,
    };
    const native = { current: () => ({ ...witness, caller }), connect: async () => codex.client };
    const invoke = (...args: string[]) =>
      runRoleSuccessorV1(provider, input, binding, args, native);
    const app = join(dirname(request.root), GAME);
    git(app, "init", "-q", "-b", "main");
    commit(app, "App fixture", {
      "docs/work/app-0001.md": workFile("app-0001", "App work", "approved", { owner: role }),
    });
    const roots = ["--repository-root", app];
    const started = await invoke("work", "start", "app-0001", ...roots);
    expect(started.code, started.stderr).toBe(0);
    const block = ["work", "block", "app-0001", ...roots, "--owner", target, "--reason", source];
    const refused = await invoke(...block, "--native-id", route.conversation);
    expect(refused).toMatchObject({ code: 1, stderr: "coordination-kit: native-caller\n" });
    const result = await invoke(...block);
    expect(result.code, result.stderr).toBe(0);
    const { notice } = JSON.parse(result.stdout);
    expect(notice).toMatchObject({ recipient: target });
    expect(codex.adds()).toMatchObject([
      { threadId: route.conversation, input: [{ text: wakeText(target) }] },
    ]);
    expect(JSON.parse((await invoke(...block)).stdout)).toMatchObject({ duplicate: true });
    expect(codex.adds()).toHaveLength(1);
    const { store } = open();
    try {
      expect(store.event(`msg.sent:${notice.id}`)).toMatchObject({
        actor: { role, nativeId: caller.conversation },
        payload: { to: source },
      });
    } finally {
      store.close();
    }
  });

  it.each(["answer", "cancel", "release", "policy-release"] as const)(
    "wakes through qualified recipient custody after %s",
    async (operation) => {
      const { codex, invoke, route } = await nativeFixture();
      let args: string[];
      if (operation === "release") {
        const set = await invoke(
          "hold",
          "set",
          "wake-hold",
          "--scope",
          "role",
          "--reason",
          "Fixture hold",
        );
        expect(set.code, set.stderr).toBe(0);
        args = ["hold", operation, "wake-hold"];
      } else if (operation === "policy-release") {
        const set = await invoke(
          "hold",
          "policy-set",
          "policy-wake",
          "--scope",
          `role:${target}`,
          "--reason",
          "Fixture policy",
          "--approval",
          "fixture:hold",
        );
        expect(set.code, set.stderr).toBe(0);
        args = ["hold", operation, "policy-wake", "--approval", "fixture:release"];
      } else {
        const opened = await invoke(
          "question",
          "open",
          "q-lifecycle-wake",
          "--title",
          "Fixture question",
        );
        expect(opened.code, opened.stderr).toBe(0);
        args = [
          "question",
          operation,
          "q-lifecycle-wake",
          operation === "answer" ? "--text" : "--reason",
          "Fixture decision",
        ];
      }
      expect(codex.adds()).toHaveLength(0);
      const result = await invoke(...args);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject(
        operation === "policy-release"
          ? { wakes: [{ role: target, status: "accepted" }] }
          : { wake: { status: "accepted" } },
      );
      expect(codex.adds()).toMatchObject([
        { threadId: route.conversation, input: [{ text: wakeText(target) }] },
      ]);
    },
  );

  it("keeps the durable original unread when custody names another recipient", async () => {
    const { binding, codex, input, open, provider, registry, witness } = await nativeFixture();
    const role = `${GAME}/tech`;
    const recipient = {
      role,
      conversation: registry.roles[role]!.conversations.codex!,
      harness: "codex" as const,
    };
    const native = {
      current: () => ({ ...witness, recipient }),
      connect: async () => codex.client,
    };
    const invoke = (...args: string[]) =>
      runRoleSuccessorV1(provider, input, binding, args, native);
    const opened = await invoke(
      "question",
      "open",
      "q-unowned-wake",
      "--title",
      "Fixture question",
    );
    expect(opened.code, opened.stderr).toBe(0);
    const result = await invoke(
      "question",
      "cancel",
      "q-unowned-wake",
      "--reason",
      "Fixture decision",
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      question: { role: target, state: "cancelled" },
      wake: { inboxPending: { count: 1 }, status: "guarded" },
    });
    expect(codex.calls).toEqual([]);
    const { store } = open();
    try {
      expect(store.index.get("messages", ["prior-msg"])).toMatchObject({
        state: "sent",
        to_role: source,
      });
      expect(store.events({ kinds: ["wake.claimed"] })).toHaveLength(0);
    } finally {
      store.close();
    }
  });
});

describe("selected message custody", () => {
  it("refuses a participant selector outside the qualified native custody", async () => {
    const { invoke, registry } = await nativeFixture();
    const other = registry.roles[`${GAME}/tech`]!.conversations.codex!;
    expect(await invoke("session", "start", "--native-id", other)).toMatchObject({
      code: 1,
      stderr: "coordination-kit: native-caller\n",
      stdout: "",
    });
  });

  it("sends one public notice for a stored actor and replays the original after restart", async () => {
    const { binding, codex, id, input, invoke, open, provider, route, send, witness } =
      await nativeFixture();
    const result = await invoke(...send);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      duplicate: false,
      message: { from: target, to: target, senderVerification: "verified" },
      wake: { status: "accepted" },
    });
    expect(codex.adds()).toMatchObject([
      { threadId: route.conversation, input: [{ text: wakeText(target) }] },
    ]);
    const { store } = open();
    try {
      expect(store.event(`msg.sent:${id}`)).toMatchObject({
        actor: { role: source, nativeId: route.conversation },
        payload: { from: source, to: source },
      });
      const claim = store.event(`wake.claimed:${String(codex.adds()[0]!.clientUserMessageId)}`);
      expect(claimedCodexWakeText(claim)).toBe(wakeText(target));
      expect(claim?.payload).toMatchObject({
        role: source,
        noticeRole: target,
        textFormat: "action-address-v1",
      });
    } finally {
      store.close();
    }
    const entry = existsSync("dist/store.js")
      ? "@andornaut/coordination-kit/build/store"
      : "./src/store.ts";
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
 import {readFileSync} from "node:fs";
 const {entry,input,binding,owner,witness,send}=JSON.parse(readFileSync(0,"utf8"));
 const {runRoleSuccessorV1}=await import(entry);
 const native={current:()=>witness,connect(){process.exit(8)}};
 const result=await runRoleSuccessorV1({current:()=>owner},input,binding,send,native);
 process.stderr.write(result.stderr);
 process.stdout.write(result.stdout);
 process.exitCode=result.code;`,
      ],
      {
        env: {},
        input: JSON.stringify({ entry, input, binding, owner: provider.current(), witness, send }),
        encoding: "utf8",
      },
    );
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout)).toMatchObject({
      duplicate: true,
      wake: { status: "coalesced" },
    });
    expect((await invoke(...send.slice(0, -1), "Conflict")).code).toBe(1);
    expect(codex.adds()).toHaveLength(1);
  });
  it("requires an exact ID and address, and honours a role hold in the successor tail", async () => {
    const { codex, id, invoke, open, route, send } = await nativeFixture();
    expect((await invoke("msg", "send", "--to", target, "--body", "Fixture original")).code).toBe(
      1,
    );
    expect((await invoke("msg", "send", id, "--to", source, "--body", "retired")).code).toBe(1);
    const { store } = open();
    try {
      expect(store.event(`msg.sent:${id}`)).toBeUndefined();
      setHold(
        store,
        { role: source, nativeId: route.conversation },
        { id: "native-hold", scope: "role", reason: "Synthetic hold" },
      );
    } finally {
      store.close();
    }
    const guarded = await invoke(...send);
    expect(guarded.code, guarded.stderr).toBe(0);
    expect(JSON.parse(guarded.stdout)).toMatchObject({
      wake: { status: "guarded", evidence: { blocker: { owner: target, id: "native-hold" } } },
    });
    expect(codex.calls).toEqual([]);
  });
  it.each([source, target])("recognizes an already queued notice for %s", async (role) => {
    const { codex, invoke, send } = await nativeFixture();
    const call = codex.client.call;
    codex.client.call = (method, params) =>
      method === "thread/queue/list"
        ? Promise.resolve({
            data: [
              {
                clientUserMessageId: "earlier",
                id: "earlier",
                input: [{ type: "text", text: wakeText(role) }],
              },
            ],
          })
        : call(method, params);
    const guarded = await invoke(...send);
    expect(guarded.code, guarded.stderr).toBe(0);
    expect(JSON.parse(guarded.stdout)).toMatchObject({
      wake: { status: "guarded", evidence: { reason: "native-notice-already-queued" } },
    });
    expect(codex.adds()).toHaveLength(0);
  });

  it("keeps a pending question guarded and refuses a stale native binding", async () => {
    const { codex, invoke, send, witness } = await nativeFixture(false);
    const guarded = await invoke(...send);
    expect(guarded.code, guarded.stderr).toBe(0);
    expect(JSON.parse(guarded.stdout)).toMatchObject({
      wake: { status: "guarded", evidence: { blocker: { owner: target, id: "q1" } } },
    });
    witness.recipient = { ...witness.recipient, conversation: COORDINATOR };
    expect((await invoke(...send)).code).toBe(1);
    witness.unknowns.push("lost");
    await expect(invoke(...send)).rejects.toThrow("native-custody");
    expect(codex.calls).toEqual([]);
  });
  it("refuses a changed receipt root before native submission", async () => {
    const { codex, input, invoke, send } = await nativeFixture();
    const layout = loadLayout(input.cutover.root);
    const call = codex.client.call;
    let redirected = "";
    codex.client.call = (method, params) => {
      if (method === "thread/queue/list" && !redirected) {
        redirected = stateRootFixture(layout);
      }
      return call(method, params);
    };
    expect((await invoke(...send)).code).toBe(1);
    expect(redirected).not.toBe("");
    expect(readdirSync(redirected)).toEqual([]);
    expect(codex.adds()).toHaveLength(0);
  });
  it("refuses loss during native probes and never repeats a committed original", async () => {
    const { codex, invoke, send, witness } = await nativeFixture();
    const call = codex.client.call;
    codex.client.call = (method, params) => {
      if (method === "thread/queue/list") {
        witness.unknowns.push("lost");
      }
      return call(method, params);
    };
    expect((await invoke(...send)).code).toBe(1);
    witness.unknowns = [];
    const result = await invoke(...send);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      duplicate: true,
      wake: { evidence: { nextAction: "reconcile-without-resending" } },
    });
    expect(codex.adds()).toEqual([]);
  });
  it("preserves the native receipt across custody loss after submission without a second add", async () => {
    const { codex, input, invoke, send, witness } = await nativeFixture();
    const call = codex.client.call;
    codex.client.call = async (method, params) => {
      const result = await call(method, params);
      if (method === "thread/queue/add") {
        witness.unknowns.push("lost");
      }
      return result;
    };
    expect((await invoke(...send)).code).toBe(1);
    expect(codex.adds()).toHaveLength(1);
    const id = String(codex.adds()[0]!.clientUserMessageId);
    const path = join(storeRoot(loadLayout(input.cutover.root)), "wake", "codex", `${id}.json`);
    expect(durable.readJson(path)).toMatchObject({
      status: "accepted",
      recipient: witness.recipient.conversation,
    });
    witness.unknowns = [];
    const retry = await invoke(...send);
    expect(JSON.parse(retry.stdout)).toMatchObject({
      duplicate: true,
      wake: { evidence: { nextAction: "reconcile-without-resending" } },
    });
    expect(codex.adds()).toHaveLength(1);
  });

  it("transfers a collected original and closes another with a linked user answer", async () => {
    const { id, invoke, send } = await nativeFixture(false);
    const sent = await invoke(...send, "--role", target);
    expect(sent.code, sent.stderr).toBe(0);
    const body = JSON.parse(sent.stdout).message.bodySha256 as string;
    expect((await invoke("msg", "inbox")).code).toBe(0);
    const transfer = [
      "msg",
      "transfer",
      "prior-msg",
      "--to",
      "question:q1",
      "--evidence",
      "fixture:handled",
    ];
    const moved = await invoke(...transfer);
    expect(moved.code, moved.stderr).toBe(0);
    expect(JSON.parse(moved.stdout)).toMatchObject({
      message: { transfer: { owner: target, ref: "q1" } },
    });
    const prompt = await invoke(
      "question",
      "open",
      "q-linked",
      "--title",
      "Inspect?",
      "--message",
      id,
    );
    expect(prompt.code, prompt.stderr).toBe(0);
    expect(JSON.parse(prompt.stdout)).toMatchObject({
      question: { message: { id, bodySha256: body } },
    });
    const answer = await invoke("question", "answer", "q-linked", "--text", "Inspect only.");
    expect(answer.code, answer.stderr).toBe(0);
    const retired = await invoke("msg", "done", id, "--question", "q-linked", "--role", source);
    expect(retired.code, retired.stderr).toBe(1);
    const done = await invoke("msg", "done", id, "--question", "q-linked");
    expect(done.code, done.stderr).toBe(0);
    expect(JSON.parse(done.stdout)).toMatchObject({
      duplicate: false,
      message: { evidence: ["question:q-linked"], to: target },
    });
  });
});

it("runs selected delivery and retries an exact review slot under the same pin after restart", async () => {
  const { binding, codex, input, native, open, provider, record, request, witness } =
    await nativeFixture();
  const built = "@andornaut/coordination-kit/build/store";
  const entry = existsSync("dist/store.js") ? built : "./src/store.ts";
  const runPinned: typeof runRoleSuccessorV1 =
    entry === built ? (await import(entry)).runRoleSuccessorV1 : runRoleSuccessorV1;
  const dkBinding = {
    ...binding,
    buildSha256: record.consumers.deliveryKit,
    consumer: "deliveryKit" as const,
  };
  const runRunner = (argv: string[], custody?: typeof native) =>
    withRoleAdmissionV1(dkBinding, () => runPinned(provider, input, binding, argv, custody));
  const layout = loadLayout(request.root);
  const app = appLayout(layout, GAME);
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const iso = "2026-11-18T15:30:00.000Z";
  const slot = Date.parse(iso) / 1000;
  const log = join(app.busDir, LOG_FILE);
  const version = ["--version", "--json"];
  const ingest = ["events", "ingest", "--app", GAME];
  const deliver = ["review", "deliver", "--app", GAME, "--slot", iso];
  const show = ["review", "show", "--app", GAME, "--slot", iso];

  function event(type: string, kind: string, work: readonly string[] | null = null): string {
    return `${JSON.stringify({
      at: "2026-11-18T15:00:00Z",
      detail: null,
      game: GAME,
      id: busEventId(GAME, type, sha),
      key: sha,
      kind,
      schema: 1,
      sha,
      status: "ok",
      type,
      work,
    })}\n`;
  }

  const denied = vi.fn(() => runPinned(provider, input, binding, version));
  await expect(
    withRoleAdmissionV1({ ...dkBinding, buildSha256: binding.buildSha256 }, denied),
  ).rejects.toThrow("role-admission");
  expect(denied).not.toHaveBeenCalled();
  const probe = await runRunner(version);
  expect(probe.code, probe.stderr).toBe(0);
  const identity = JSON.parse(probe.stdout);
  expect(identity).toMatchObject({
    schema: 1,
    distSha256: entry === built ? sha256(readFileSync("dist/cli.js")) : "0".repeat(64),
  });
  for (const argv of [version, ingest, deliver, show]) {
    // eslint-disable-next-line no-await-in-loop
    await expect(
      runPinned(provider, input, { ...binding, buildSha256: digest("wrong") }, argv),
    ).rejects.toThrow("role-admission");
    // eslint-disable-next-line no-await-in-loop
    await expect(
      runPinned(provider, input, { ...binding, openSha256: digest("stale") }, argv),
    ).rejects.toThrow("role-admission");
  }
  expect(existsSync(log)).toBe(false);
  expect(codex.calls).toEqual([]);
  mkdirSync(app.busDir, { recursive: true });
  writeFileSync(
    log,
    event("gate_passed", "gate") + event("push", "push") + event("ci_success", "ci"),
  );
  const initial = await runRunner(ingest);
  expect(initial.code, initial.stderr).toBe(0);
  expect(JSON.parse(initial.stdout)).toMatchObject({ appId: GAME, completed: 0, delivered: 3 });
  expect(codex.calls).toEqual([]);
  appendFileSync(log, event("deploy_success", "deploy", ["ck-0157"]));
  const deployed = await runRunner(ingest, native);
  expect(deployed.code, deployed.stderr).toBe(0);
  expect(JSON.parse(deployed.stdout)).toMatchObject({ appId: GAME, completed: 1, delivered: 1 });
  expect(codex.adds()).toEqual([
    expect.objectContaining({ input: [expect.objectContaining({ text: wakeText(target) })] }),
  ]);
  const reviewed = await runRunner(deliver, native);
  expect(reviewed.code, reviewed.stderr).toBe(0);
  expect(JSON.parse(reviewed.stdout)).toMatchObject({
    appId: GAME,
    cli: { distSha256: identity.distSha256, version: identity.version },
    slot: iso,
    status: "delivered",
  });
  const inspected = await runRunner(show);
  expect(inspected.code, inspected.stderr).toBe(0);
  expect(JSON.parse(inspected.stdout)).toMatchObject({ appId: GAME, recipient: source, slot: iso });

  const receipt = join(reviewResultsDir(layout, app), `${slot}.json`);
  const saved = readFileSync(receipt, "utf8");
  const cursor = readFileSync(join(app.busDir, CURSOR_FILE));
  const before = open();
  const head = before.store.head();
  try {
    expect(messageRow(before.store, derivedId("complete", GAME, sha))).toMatchObject({
      from_role: "delivery-kit",
      to_role: source,
    });
    expect(JSON.parse(saved)).toMatchObject({
      briefHash: before.store.eventByKey(reviewBriefKey(GAME, slot))?.hash,
      schema: 2,
    });
  } finally {
    before.store.close();
  }

  // A fresh process with the same disk-backed deployment. Any native connection is a failure.
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 import {readFileSync} from "node:fs";
 const {entry,input,binding,dkBinding,owner,witness,commands}=JSON.parse(readFileSync(0,"utf8"));
 const {runRoleSuccessorV1}=await import(entry);
 const {withRoleAdmissionV1}=await import(entry.replace(/store(\\.ts)?$/, "shared$1"));
 const native={current:()=>witness,connect(){process.exit(8)}};
 const results=[];
 for(const argv of commands){
   results.push(await withRoleAdmissionV1(dkBinding, () =>
     runRoleSuccessorV1({current:()=>owner},input,binding,argv,native)));
 }
 process.stdout.write(JSON.stringify(results));`,
    ],
    {
      encoding: "utf8",
      env: {},
      input: JSON.stringify({
        binding,
        commands: [deliver, show, ingest, version],
        dkBinding,
        entry,
        input,
        owner: provider.current(),
        witness,
      }),
    },
  );
  expect(child.status, child.stderr).toBe(0);
  const [retried, shown, ingested, probed] = JSON.parse(child.stdout);
  expect(probed).toEqual(probe);
  expect(retried).toEqual(reviewed);
  expect(shown).toEqual(inspected);
  expect(ingested).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(ingested.stdout)).toMatchObject({ completed: 0, delivered: 0 });
  expect(readFileSync(receipt, "utf8")).toBe(saved);
  expect(readFileSync(join(app.busDir, CURSOR_FILE))).toEqual(cursor);
  const restarted = open();
  try {
    expect(restarted.store.head()).toEqual(head);
  } finally {
    restarted.store.close();
  }
});

async function claudeSuccessor() {
  const { active, input, provider, registry, start } = await successorFixture({
    clearQuestion: true,
    dual: "distinct",
  });
  const { binding, invoke } = start();
  const open = () =>
    openRoleContinuation(
      TEST_CONTEXT,
      { current: () => active, openSha256: binding.openSha256 },
      input.cutover,
    );
  async function select(harness: string, revision: number) {
    const result = await invoke(
      "harness",
      "select",
      "--role",
      target,
      "--harness",
      harness,
      "--expected-revision",
      String(revision),
    );
    expect(result.code, result.stderr).toBe(0);
  }
  await select("claude", 69);
  const route = { role: target, harness: "claude" as const, conversation: COORDINATOR };
  const session = await invoke("session", "start", "--native-id", COORDINATOR);
  expect(session.code, session.stderr).toBe(0);
  const { store } = open();
  const sessionHash = store.events({ kinds: ["session.started"] }).at(-1)!.hash;
  store.close();
  const role = `${GAME}/tech`;
  const caller = {
    role,
    harness: "codex" as const,
    conversation: registry.roles[role]!.conversations.codex!,
  };
  const channelId = "00000000-0000-4000-8000-000000000890";
  const witness = {
    schema: 1 as const,
    epoch: binding.epoch,
    openSha256: binding.openSha256,
    caller: route,
    recipient: route,
    custody: "held" as const,
    unknowns: [] as string[],
    stateRoot: storeRoot(loadLayout(input.cutover.root)),
    claude: { channelId, sessionHash },
  };
  const native = { current: () => witness };
  const directory = join(
    witness.stateRoot,
    "wake",
    "claude",
    binding.epoch,
    COORDINATOR,
    channelId,
  );
  const connect = (fail = false) => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const done = serveRoleClaudeChannelV1(provider, input, binding, native, {
      input: stream,
      write(line) {
        if (fail && line.includes("notifications/claude/channel")) {
          throw Error("broken pipe");
        }
        lines.push(line);
        return true;
      },
    });
    const emit = (method: string, id?: number) =>
      stream.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
    const ready = () => {
      emit("initialize", 1);
      emit("notifications/initialized");
    };
    return { stream, lines, done, emit, ready };
  };
  const send = () =>
    runRoleSuccessorV1(
      provider,
      input,
      binding,
      [
        "msg",
        "send",
        "00000000-0000-4000-8000-000000000891",
        "--to",
        target,
        "--body",
        "Never announce this",
      ],
      { current: () => ({ ...witness, caller }) },
    );
  return { connect, send, witness, directory, binding, input, provider, open, select };
}

describe("selected Claude channel custody", () => {
  it("requires a proven handshake and resumes an unsent wake once on exact restart", async () => {
    const { binding, connect, directory, input, provider, send, witness } = await claudeSuccessor();
    const first = connect();
    first.emit("initialize", 1);
    expect((await send()).code).toBe(1);
    first.emit("notifications/initialized");
    const result = await send();
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ wake: { status: "accepted" } });
    const id = (JSON.parse(result.stdout) as { wake: { evidence: { wake: string } } }).wake.evidence
      .wake;
    first.stream.end();
    expect(await first.done).toBe(0);
    const entry = existsSync("dist/store.js")
      ? "@andornaut/coordination-kit/build/store"
      : "./src/store.ts";
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import {PassThrough} from "node:stream";
    import {readFileSync} from "node:fs";
    const {entry,input,binding,witness,owner}=JSON.parse(readFileSync(0,"utf8"));
    const {serveRoleClaudeChannelV1}=await import(entry);
    const stream=new PassThrough();
    const lines=[];
    const done=serveRoleClaudeChannelV1({current:()=>owner},input,binding,{current:()=>witness},{
      input:stream,write(line){lines.push(line);return true;}
    });
    for(const message of [{id:1,method:"initialize"},{method:"notifications/initialized"}]){
      stream.write(JSON.stringify({jsonrpc:"2.0",...message})+"\\n");
    }
    stream.end();
    process.exitCode=await done;
    process.stdout.write(JSON.stringify(lines));
    `,
      ],
      {
        env: {},
        encoding: "utf8",
        input: JSON.stringify({ entry, input, binding, witness, owner: provider.current() }),
      },
    );
    expect(child.status, child.stderr).toBe(0);
    const lines = JSON.parse(child.stdout) as string[];
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toMatchObject({
      method: "notifications/claude/channel",
      params: { content: wakeText(target), meta: { seq: "1" } },
    });
    expect(lines.join("")).not.toContain("Never announce this");
    expect(durable.readJson(join(directory, `${id}.json`))).toMatchObject({
      wake: id,
      status: "written",
      lineSha256: sha256(lines[1]!),
    });
    const third = connect();
    third.ready();
    expect(third.lines).toHaveLength(1);
    expect(JSON.parse((await send()).stdout)).toMatchObject({ duplicate: true });
    third.stream.end();
    expect(await third.done).toBe(0);
  });
  it("refuses the previous session after switching away and back", async () => {
    const { connect, select, send } = await claudeSuccessor();
    const channel = connect();
    channel.ready();
    await select("default", 70);
    expect((await send()).code).toBe(1);
    await select("claude", 71);
    expect(await send()).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("claude-session"),
    });
    channel.stream.end();
    await channel.done;
    await expect(connect().done).rejects.toThrow("claude-session");
  });
  it("withholds output when a newer session supersedes the admitted one", async () => {
    const { connect, open, send } = await claudeSuccessor();
    const channel = connect();
    channel.ready();
    expect((await send()).code).toBe(0);
    const { store } = open();
    try {
      recordSession(
        store,
        { role: source, nativeId: COORDINATOR },
        { cwd: ".", harness: "claude", key: "new-session", version: "fixture" },
      );
    } finally {
      store.close();
    }
    channel.emit("ping", 2);
    expect(await channel.done).toBe(1);
    expect(channel.lines.join("")).not.toContain("notifications/claude/channel");
  });

  it("does not retry ambiguous notification writes", async () => {
    const { connect, send } = await claudeSuccessor();
    const first = connect(true);
    first.ready();
    expect((await send()).code).toBe(0);
    first.emit("ping", 2);
    expect(await first.done).toBe(1);
    const restart = connect();
    restart.ready();
    expect(await restart.done).toBe(1);
    expect(restart.lines).toHaveLength(1);
  });
  it("denies false session evidence, concurrent channels and lost custody", async () => {
    const { connect, send, witness } = await claudeSuccessor();
    const hash = witness.claude.sessionHash;
    witness.claude.sessionHash = digest("other");
    await expect(connect().done).rejects.toThrow("claude-session");
    witness.claude.sessionHash = hash;
    const first = connect();
    first.ready();
    await expect(connect().done).rejects.toThrow("held");
    expect((await send()).code).toBe(0);
    witness.unknowns.push("lost");
    first.emit("ping", 2);
    expect(await first.done).toBe(1);
    expect(first.lines).toHaveLength(1);
  });
});

it("refuses out-of-order initialization and closes a selected channel on durable drain", async () => {
  const { binding, connect, send } = await claudeSuccessor();
  const broken = connect();
  broken.emit("notifications/initialized");
  expect(await broken.done).toBe(1);
  const channel = connect();
  channel.ready();
  expect((await send()).code).toBe(0);
  const closure = {
    directory: binding.directory,
    epoch: "00000000-0000-4000-8000-000000000999",
    openSha256: binding.openSha256,
  };
  expect(() => closeRoleAdmissionV1(closure)).toThrow("held");
  channel.emit("ping", 3);
  expect(await channel.done).toBe(1);
  expect(channel.lines).toHaveLength(1);
  expect(closeRoleAdmissionV1(closure).epoch).toBe(closure.epoch);
  await expect(connect().done).rejects.toThrow("role-admission-refused");
});

it("observes only the latest exact selected review lineage for the native parent", async () => {
  const { active, binding, input, invoke, provider, route, witness } = await nativeFixture();
  const selected = await invoke(
    "harness",
    "select",
    "--role",
    target,
    "--harness",
    "codex",
    "--expected-revision",
    "69",
  );
  expect(selected.code, selected.stderr).toBe(0);
  const native = { current: () => ({ ...witness, recipient: null, stateRoot: null }) };
  const worker = "00000000-0000-4000-8000-000000000883";
  const inspect = () => inspectRoleWorkerV1(provider, input, binding, native, worker);
  await expect(inspect()).rejects.toThrow("worker-review");
  const { store } = openRoleContinuation(
    TEST_CONTEXT,
    { current: () => active, openSha256: binding.openSha256 },
    input.cutover,
  );
  const slot = Math.floor(Date.now() / 1000) - 3;
  const record = (revision: number, offset: number) =>
    store.append({
      actor: { role: "delivery-kit", nativeId: null },
      at: new Date((slot + offset) * 1000).toISOString(),
      key: `review.brief:worker:${offset}`,
      kind: "review.brief",
      payload: {
        game: GAME,
        messageId: `worker-${offset}`,
        slot: slot + offset,
        recipient: source,
        result: { status: "delivered" },
        native: {
          registryRevision: revision,
          workers: [
            {
              role: source,
              lineage: { parentNativeId: route.conversation, workerNativeIds: [worker] },
            },
          ],
        },
      },
    }).event;
  try {
    record(69, 0);
    await expect(inspect()).rejects.toThrow("worker-unverified");
    const current = record(70, 1);
    expect(await inspect()).toMatchObject({
      evidenceSha256: current.hash,
      registryRevision: 70,
      parentRole: target,
      storedParentRole: source,
      workerNativeId: worker,
    });
    const work = store.append({
      actor: { role: source, nativeId: worker },
      at: new Date().toISOString(),
      key: "work.started:coordination-kit:ck-0200",
      kind: "work.started",
      payload: { id: "ck-0200", repository: "coordination-kit", owner: source, parent: null },
    }).event;
    const recordPath = join(
      storePath(loadLayout(input.cutover.root)),
      `successor-${provider.current().selected.epoch}`,
      "roles",
      source,
      "workers",
      worker,
      "work",
      "coordination-kit",
      "ck-0200",
      `${work.seq}.json`,
    );
    expect(durable.readJson(recordPath)).toMatchObject({
      verifiedWorker: { registryRevision: 70, evidenceSha256: current.hash },
    });
    record(69, 2);
    await expect(inspect()).rejects.toThrow("worker-unverified");
  } finally {
    store.close();
  }
});

async function moveFixture() {
  const data = await selectorFixture("move");
  const { approved, gate: directory, layout, record } = data;
  const from = layout.root;
  const to = join(dirname(from), target);
  const stateRoot = storeRoot(layout);
  const { admissionSha256, consumers, epoch } = record;
  const held = { admissionSha256, consumers, epoch };
  const file = join(directory, "checkout-approval.json");
  const {
    authorityDigest,
    configDigest,
    head,
    registryDigest,
    registryRevision,
    routeDigest,
    selection,
  } = approved;
  const approval = {
    ...held,
    action: "approve-checkout-rebind",
    authoritySha256: sha256(readFileSync(join(layout.varDir, "coordination-authority.json"))),
    sourceFenceSha256: sha256(readFileSync(join(storePath(layout), "source-fence.json"))),
    authorityDigest,
    configDigest,
    decision: "q-ck-absolute-checkout-path",
    directory,
    evidenceSha256: digest("continuous drain and local data inventory"),
    from,
    gitHead: git(from, "rev-parse", "HEAD"),
    head,
    registryDigest,
    registryRevision,
    routeDigest,
    schema: 1,
    selection,
    stateRoot,
    to,
  };
  writeFixtureJson(file, approval);
  const expected = sha256(readFileSync(file));
  const request = {
    approval: { expected, file },
    directory,
    from,
    schema: 1 as const,
    stateRoot,
    to,
  };
  const witness = {
    ...held,
    approvalSha256: expected,
    externalEffects: "drained" as const,
    inFlight: 0 as const,
    nativeCustody: "drained" as const,
    schema: 1 as const,
    unknowns: [] as string[],
    writers: "excluded" as const,
  };
  const provider = { current: () => witness };
  const entry = "@andornaut/coordination-kit/build/store";
  const runMove: typeof runCheckoutRebindV1 = existsSync("dist/store.js")
    ? (await import(entry)).runCheckoutRebindV1
    : runCheckoutRebindV1;
  const prepare = () => runMove(provider, request, { kind: "prepare" });
  const perform = (kind: "activate" | "cancel" | "verify", preparedSha256: string) =>
    runMove(provider, request, { kind, preparedSha256 });
  return { approval, data, from, layout, perform, prepare, request, stateRoot, to, witness };
}

describe("checkout rebind", () => {
  it("keeps renamed workspace work continuous without rewriting either stored reference", async () => {
    const { from, perform, prepare, to } = await moveFixture();
    const prepared = await prepare();
    renameSync(from, to);
    await perform("activate", prepared.preparedSha256);
    const layout = loadLayout(to);
    const registry = readRegistry(layout);
    const nativeId = registry.roles[source]!.conversations.codex!;
    const actor = { nativeId, role: source };
    const old = { id: "gc-0061", repository: source };
    const current = { ...old, repository: target };
    const unstarted = { id: "gc-0072", repository: source };
    const orphan = { id: "ak-0096", repository: "art-kit" };
    const leftChild = { id: "ak-0095", repository: "art-kit" };
    const rightChild = { id: "ada-0708", repository: GAME };
    commit(to, "Workspace work fixture", {
      "docs/work/gc-0061.md": workFile(old.id, "Renamed work", "approved", { owner: source }),
      "docs/work/gc-0070.md": workFile("gc-0070", "Dual stored records", "approved", {
        owner: source,
      }),
      "docs/work/gc-0072.md": workFile(unstarted.id, "Parent without a record", "approved", {
        owner: source,
      }),
      "docs/work/gc-0071.md": workFile("gc-0071", "Current-only work", "approved", {
        owner: source,
      }),
    });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      startWork(store, actor, { owner: source, parent: null, ref: old });
      recordEvidence(store, actor, { ref: old, sha: "1234567", stage: "published" });
      startWork(store, actor, { owner: source, parent: old, ref: leftChild });
      startWork(store, actor, { owner: source, parent: current, ref: rightChild });
      startWork(store, actor, { owner: source, parent: unstarted, ref: orphan });
      sendMessage(store, actor, {
        body: "Work handoff",
        id: "rename-handoff",
        intent: "queue",
        to: source,
      });
      readInbox(store, actor);
      for (const [repository, sha] of [
        [source, "2345678"],
        [target, "3456789"],
      ] as const) {
        const ref = { id: "gc-0070", repository };
        startWork(store, actor, { owner: source, parent: null, ref });
        recordEvidence(store, actor, { ref, sha, stage: "verified" });
      }
      startWork(store, actor, {
        owner: source,
        parent: null,
        ref: { id: "gc-0071", repository: target },
      });
    } finally {
      store.close();
    }
    const scoped = ["--repository-root", to, "--coordinator-root", to];
    const found = await run([
      "work",
      "find",
      old.id,
      "--coordinator-root",
      to,
      "--scope",
      "workspace",
    ]);
    expect(found.report).toMatchObject({ status: "match", matches: [{ repository: target }] });
    const all = await run(["work", "find", old.id, "--coordinator-root", to, "--scope", "all"]);
    expect(all.report).toMatchObject({ matches: [{ repository: target }] });
    const shown = await run(["work", "show", old.id, ...scoped]);
    expect(shown.report).toMatchObject({
      record: {
        children: [rightChild, leftChild],
        evidence: [{ stage: "published" }],
        repositoryContinuity: { conflict: false, records: [{ repository: source }] },
      },
      repository: target,
    });
    expect((await run(["work", "show", unstarted.id, ...scoped])).report).toMatchObject({
      children: [orphan],
      record: null,
    });
    expect(
      (
        await run([
          "--root",
          to,
          "msg",
          "transfer",
          "rename-handoff",
          "--to",
          `work:${target}:${old.id}`,
          "--evidence",
          "test:rebind",
          "--native-id",
          nativeId,
        ])
      ).report,
    ).toMatchObject({ message: { state: "handled" } });
    const history = await run(["work", "history", old.id, ...scoped]);
    expect(history.report).toMatchObject({
      events: [{ payload: { repository: source } }, { payload: { repository: source } }],
    });
    const evidence = (id: string) =>
      run([
        "work",
        "evidence",
        id,
        "--stage",
        "verified",
        "--sha",
        "4567890",
        "--native-id",
        nativeId,
        ...scoped,
      ]);
    expect((await evidence(old.id)).report).toMatchObject({
      duplicate: false,
      record: { children: [rightChild, leftChild], repository: source },
      repository: target,
    });
    expect((await evidence(old.id)).report).toMatchObject({ duplicate: true });
    expect((await run(["work", "show", "gc-0071", ...scoped])).report).toMatchObject({
      record: { repository: target },
    });
    const collision = await run(["work", "show", "gc-0070", ...scoped]);
    expect(collision.report).toMatchObject({
      record: {
        evidence: expect.arrayContaining([
          expect.objectContaining({ sha: "2345678" }),
          expect.objectContaining({ sha: "3456789" }),
        ]),
        repositoryContinuity: {
          conflict: true,
          records: [{ repository: target }, { repository: source }],
        },
      },
    });
    const snapshot = Store.readLayout(TEST_CONTEXT, layout)!;
    const head = snapshot.verify().head;
    snapshot.close();
    expect((await evidence("gc-0070")).err).toContain("work-repository-conflict");
    const after = Store.readLayout(TEST_CONTEXT, layout)!;
    expect(after.verify().head).toEqual(head);
    after.close();
  });

  it("finishes only compatible started pairs after rebind and preserves the journal on refusal", async () => {
    const { from, perform, prepare, to } = await moveFixture();
    const { preparedSha256 } = await prepare();
    renameSync(from, to);
    await perform("activate", preparedSha256);
    const layout = loadLayout(to);
    const nativeId = readRegistry(layout).roles[source]!.conversations.codex!;
    const actor = { nativeId, role: source };
    const id = "gc-0061";
    const refused = [
      "gc-0062",
      "gc-0063",
      "gc-0064",
      "gc-0065",
      "gc-0066",
      "gc-0067",
      "gc-0068",
      "gc-0069",
    ];
    const files = (status: "approved" | "done") =>
      Object.fromEntries(
        [id, ...refused].map((key) => [
          `docs/work/${key}.md`,
          workFile(key, "Rename finish fixture", status, { owner: source }),
        ]),
      );
    commit(to, "Approved work", files("approved"));
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const child = { id: "ak-0095", repository: "art-kit" };
    const peerChild = { id: "ada-0708", repository: GAME };
    const left = (id: string) => ({ id, repository: source });
    const right = (id: string) => ({ id, repository: target });
    try {
      for (const key of [id, ...refused]) {
        startWork(
          store,
          { ...actor, worker: "historical" },
          { owner: source, parent: null, ref: left(key) },
        );
        startWork(store, key === "gc-0067" ? { ...actor, role: `${GAME}/tech` } : actor, {
          owner: key === "gc-0062" ? `${GAME}/tech` : source,
          parent: key === "gc-0063" ? left("gc-0080") : null,
          ref: right(key),
        });
      }
      readyWork(store, actor, { ref: right("gc-0064") });
      for (const ref of [left("gc-0065"), right("gc-0065")]) {
        finishWork(store, actor, { owner: source, ref });
      }
      setHold(store, actor, { id: "finish-hold", reason: "Keep held", scope: "work:gc-0066" });
      openQuestion(store, actor, {
        codex: { dependsOn: [left("gc-0068")], thread: nativeId },
        id: "q-rebind-finish",
        title: "Pending finish dependency",
      });
      blockWork(store, actor, { owner: null, reason: "Keep the block", ref: right("gc-0069") });
      recordEvidence(store, actor, { ref: left(id), sha: "1234567", stage: "published" });
      recordEvidence(store, actor, { ref: right(id), sha: "2345678", stage: "verified" });
      startWork(store, actor, { owner: source, parent: left(id), ref: child });
      startWork(store, actor, { owner: source, parent: right(id), ref: peerChild });
    } finally {
      store.close();
    }
    const scoped = ["--repository-root", to, "--coordinator-root", to];
    const finish = (id: string, previous = ["--previous-repository", source]) =>
      run(["work", "finish", id, "--native-id", nativeId, ...previous, ...scoped]);
    expect((await finish(id)).err).toContain("work-not-done");
    commit(to, "Record work complete", files("done"));
    const head = () => {
      const snapshot = Store.readLayout(TEST_CONTEXT, layout)!;
      try {
        return snapshot.verify().head;
      } finally {
        snapshot.close();
      }
    };
    const before = head();
    const refusalCodes: Record<string, string> = {
      "gc-0066": "work-held",
      "gc-0068": "work-question-pending",
    };
    for (const [key, previous, code] of [
      [id, [], "work-repository-conflict"],
      [id, ["--previous-repository", target], "work-repository-conflict"],
      ...refused.map(
        (key) =>
          [
            key,
            ["--previous-repository", source],
            refusalCodes[key] ?? "work-repository-conflict",
          ] as const,
      ),
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect((await finish(key, [...previous])).err).toContain(code);
    }
    expect(head()).toEqual(before);
    const finished = await finish(id);
    expect(finished.code, finished.err).toBe(0);
    const record = {
      children: [peerChild, child],
      finishedStatus: "done",
      repositoryContinuity: {
        conflict: false,
        records: [
          { pairedFinishRepository: source, repository: target, state: "finished" },
          { pairedFinishRepository: target, repository: source, state: "finished" },
        ],
      },
      state: "finished",
    };
    expect(finished.report).toMatchObject({ duplicate: false, record });
    const { evidence } = (finished.report as { record: { evidence: { sha: string }[] } }).record;
    expect(evidence.map(({ sha }) => sha).sort()).toEqual(["1234567", "2345678"]);
    const after = head();
    expect(after.seq).toBe(before.seq + 2);
    expect((await finish(id)).report).toMatchObject({ duplicate: true, record });
    expect((await run(["work", "show", id, ...scoped])).report).toMatchObject({ record });
    const found = await run(["work", "find", id, "--coordinator-root", to, "--scope", "workspace"]);
    expect(found.report).toMatchObject({
      matches: [{ blocked: false, repository: target, store: record }],
      status: "match",
    });
    const status = await run(["status", "--coordinator-root", to, "--scope", "workspace"]);
    const { items } = status.report as { items: { id: string }[] };
    expect(items.find((item) => item.id === id)).toMatchObject({
      blocked: false,
      repository: target,
      store: record,
    });
    const history = (await run(["work", "history", id, ...scoped])).report;
    expect(history).toMatchObject({
      events: [
        { kind: "work.started", payload: { repository: source } },
        { kind: "work.started", payload: { repository: target } },
        { kind: "work.evidence", payload: { repository: source } },
        { kind: "work.evidence", payload: { repository: target } },
        {
          kind: "work.finished",
          payload: { pairedRepository: source, repository: target },
          seq: before.seq + 1,
        },
        {
          kind: "work.finished",
          payload: { pairedRepository: target, repository: source },
          seq: before.seq + 2,
        },
      ],
    });
    expect(head()).toEqual(after);
  });

  it("fences existing writers, resumes the same primary checkout and appends to the surviving reset", async () => {
    const { data, from, layout, perform, prepare, to } = await moveFixture();
    const stale = Store.forLayout(TEST_CONTEXT, layout);
    const before = stale.verify();
    const authority = (at: Layout) => [
      readFileSync(join(at.varDir, "coordination-authority.json")),
      readFileSync(join(storePath(at), "source-fence.json")),
    ];
    const original = authority(layout);
    const append = (store: Store) =>
      openQuestion(store, { nativeId: null, role: source }, { id: "q-after", title: "After move" });
    const prepared = await prepare();
    const pin = prepared.preparedSha256;
    expect(await prepare()).toEqual(prepared);
    expect(await perform("verify", pin)).toEqual(prepared);
    expect(() => append(stale)).toThrow("rebind-incomplete");
    expect(() => Store.forLayout(TEST_CONTEXT, layout)).toThrow("rebind-incomplete");
    await expect(perform("activate", pin)).rejects.toThrow("rebind-phase");
    renameSync(from, to);
    const current = loadLayout(to);
    expect(() => append(stale)).toThrow();
    stale.close();
    expect(existsSync(from)).toBe(false);
    expect(() => Store.forLayout(TEST_CONTEXT, current)).toThrow("rebind-incomplete");
    expect(await perform("verify", pin)).toMatchObject({ phase: "prepared", root: to });
    await expect(perform("activate", digest("wrong"))).rejects.toThrow("rebind-pin");
    const active = await perform("activate", pin);
    expect(await perform("activate", pin)).toEqual(active);
    expect(await perform("verify", pin)).toEqual(active);
    expect(active).toMatchObject({
      phase: "active",
      authorityDigest: data.approved.authorityDigest,
      head: before.head,
    });
    expect(authority(current)).toEqual(original);
    expect(readFileSync(join(to, "var", "games", GAME, "bus", "events.jsonl"), "utf8")).toBe(
      "fixture\n",
    );
    mkdirSync(join(from, ".codex-attachments"), { recursive: true });
    const store = Store.forLayout(TEST_CONTEXT, current);
    expect(store.verify()).toEqual(before);
    append(store);
    const next = store.verify().head;
    expect(store.eventAt(next.seq)?.prevHash).toBe(before.head.hash);
    expect(next.seq).toBe(before.head.seq + 1);
    store.close();
    const reopened = Store.readLayout(TEST_CONTEXT, current, "inspect")!;
    expect(reopened.verify().head).toEqual(next);
    reopened.close();
    mkdirSync(join(from, ".git"));
    expect(() => Store.forLayout(TEST_CONTEXT, current)).toThrow("rebind-binding");
    const messageId = "10000000-0000-4000-8000-000000000001";
    const messages = [
      ["msg", "send", messageId, "--role", source, "--to", source, "--body", "Fixture"],
      ["msg", "inbox", "--role", source],
      ["msg", "status", messageId],
      ["msg", "history"],
      ["msg", "done", messageId, "--role", source],
    ];
    for (const result of await Promise.all(messages.map((args) => run(["--root", to, ...args])))) {
      expect(result).toMatchObject({ code: 1, err: "coordination-kit: rebind-binding\n" });
    }
    renameSync(from, join(to, "retired-source-fixture"));
    await expect(perform("activate", pin)).rejects.toThrow("rebind-approval");
    expect(authority(current)).toEqual(original);
  });

  it("recovers exact interrupted publications in a fresh process without repairing on verify", async () => {
    const { from, perform, prepare, request, stateRoot, to, witness } = await moveFixture();
    const prepared = await prepare();
    const action = { kind: "activate", preparedSha256: prepared.preparedSha256 };
    const intent = readdirSync(stateRoot).find((name) => name.startsWith("checkout-rebind-"))!;
    const extra = join(stateRoot, `.${intent}.123.000000000000.tmp`);
    linkSync(join(stateRoot, intent), extra);
    await expect(perform("verify", prepared.preparedSha256)).rejects.toThrow();
    expect(existsSync(extra)).toBe(true);
    expect(await prepare()).toEqual(prepared);
    expect(existsSync(extra)).toBe(false);
    renameSync(from, to);
    const entry = existsSync("dist/store.js")
      ? "@andornaut/coordination-kit/build/store"
      : "./src/store.ts";
    const activate = () =>
      spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
      import {readFileSync} from "node:fs";
      const {entry,action,request,witness}=JSON.parse(readFileSync(0,"utf8"));
      const {runCheckoutRebindV1}=await import(entry);
      const result=await runCheckoutRebindV1({current:()=>witness},request,action);
      process.stdout.write(JSON.stringify(result));
    `,
        ],
        { env: {}, encoding: "utf8", input: JSON.stringify({ entry, action, request, witness }) },
      );
    const first = activate();
    expect(first.status, first.stderr).toBe(0);
    const dir = loadLayout(to).varDir;
    const interrupted = join(dir, ".checkout-rebind.json.123.000000000000.tmp");
    linkSync(join(dir, "checkout-rebind.json"), interrupted);
    const retry = activate();
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toEqual(first.stdout);
    expect(existsSync(interrupted)).toBe(false);
  });

  it("fences ordinary harness selection, held registry updates and root recreation", async () => {
    const { from, layout, prepare, to } = await moveFixture();
    const registry = readRegistry(layout);
    await prepare();
    expect(
      await run([
        "--coordinator-root",
        from,
        "harness",
        "select",
        "--role",
        source,
        "--expected-revision",
        "68",
        "--harness",
        "codex",
      ]),
    ).toMatchObject({ code: 1, err: expect.stringContaining("rebind-incomplete") });
    const held = holdLock(layout.registryLock);
    try {
      expect(() =>
        updateRegistry(TEST_CONTEXT.clock, layout, 68, () => undefined, { held }),
      ).toThrow("rebind-incomplete");
      expect(() => createRegistry(TEST_CONTEXT.clock, layout, registry, { held })).toThrow(
        "rebind-incomplete",
      );
    } finally {
      held.release();
    }
    expect(readRegistry(layout)).toEqual(registry);
    renameSync(from, to);
    expect(() => updateRegistry(TEST_CONTEXT.clock, layout, 68, () => undefined)).toThrow(
      "rebind-root",
    );
    expect(existsSync(from)).toBe(false);
    expect(() => updateRegistry(TEST_CONTEXT.clock, loadLayout(to), 68, () => undefined)).toThrow(
      "rebind-incomplete",
    );
  });

  it("does not recreate a journal moved between the transaction precheck and lock acquisition", async () => {
    const { from, layout, to } = await moveFixture();
    const stale = Store.forLayout(TEST_CONTEXT, layout);
    const acquire = lockModule.holdLock;
    const spy = vi.spyOn(lockModule, "holdLock").mockImplementationOnce((path, options) => {
      renameSync(from, to);
      return acquire(path, options);
    });
    try {
      expect(() => stale.transaction(() => undefined)).toThrow();
      expect(spy).toHaveBeenCalledOnce();
      expect(existsSync(from)).toBe(false);
    } finally {
      spy.mockRestore();
      stale.close();
    }
  });

  it("rechecks the stationary intent under the writer lock before recovering prepared bytes", async () => {
    const { data, layout, prepare, stateRoot } = await moveFixture();
    const stale = Store.forLayout(TEST_CONTEXT, layout);
    await prepare();
    const file = join(
      stateRoot,
      readdirSync(stateRoot).find((n) => n.startsWith("checkout-rebind-"))!,
    );
    const staged = `${file}.staged`;
    renameSync(file, staged);
    const pending = join(
      tailPath(storePath(layout), data.approved.selection),
      "journal",
      ".prepare.json",
    );
    writeFileSync(pending, "unrecovered");
    const acquire = lockModule.holdLock;
    const spy = vi.spyOn(lockModule, "holdLock").mockImplementationOnce((path, options) => {
      renameSync(staged, file);
      return acquire(path, options);
    });
    try {
      expect(() => stale.transaction(() => undefined)).toThrow("rebind-incomplete");
      expect(readFileSync(pending, "utf8")).toBe("unrecovered");
    } finally {
      spy.mockRestore();
      stale.close();
    }
  });

  it("requires independently approved authority and fence bytes even before preparation", async () => {
    const { layout, prepare } = await moveFixture();
    for (const path of [
      join(layout.varDir, "coordination-authority.json"),
      join(storePath(layout), "source-fence.json"),
    ]) {
      const original = readFileSync(path);
      appendFileSync(path, " ");
      // eslint-disable-next-line no-await-in-loop
      await expect(prepare()).rejects.toThrow("rebind-approval");
      writeFileSync(path, original);
    }
    updateRegistry(TEST_CONTEXT.clock, layout, 68, () => undefined);
    await expect(prepare()).rejects.toThrow("rebind-approval");
  });

  it("refuses a replaced sibling worktree and changed activation or transfer checkpoint targets", async () => {
    const { from, layout, perform, prepare } = await moveFixture();
    const checkpoints = [
      join(from, "var", "local-check.md"),
      join(from, readRegistry(layout).transfers[0]!.checkpoint),
    ];
    mkdirSync(dirname(checkpoints[1]!), { recursive: true });
    const { preparedSha256 } = await prepare();
    const check = () => perform("verify", preparedSha256);
    for (const path of checkpoints) {
      symlinkSync(layout.configFile, path);
      // eslint-disable-next-line no-await-in-loop
      await expect(check()).rejects.toThrow("rebind-checkpoint");
      renameSync(path, `${path}.saved`);
    }
    expect(await check()).toMatchObject({ phase: "prepared" });
    const sibling = join(dirname(from), "art-kit", ".worktrees", "coordinator");
    renameSync(sibling, `${sibling}.saved`);
    mkdirSync(sibling);
    await expect(check()).rejects.toThrow("rebind-pin");
  });

  it("pins missing accepted and active-confirmed checkpoints under a local alias across rename", async () => {
    const { from, layout, perform, prepare, to } = await moveFixture();
    const registry = readFileSync(layout.registryFile);
    const handoffs = join(from, "var/handoffs");
    mkdirSync(join(handoffs, "game-coordinator"), { recursive: true });
    symlinkSync("game-coordinator", join(handoffs, "game-dev"));
    const { preparedSha256 } = await prepare();
    const verify = () => perform("verify", preparedSha256);
    expect(await verify()).toMatchObject({ phase: "prepared" });
    renameSync(from, to);
    expect(await verify()).toMatchObject({ phase: "prepared" });
    const alias = join(to, "var/handoffs/game-dev");
    const destination = join(to, "var/handoffs/game-coordinator");
    const leaf = join(alias, "handoff-current.json");
    writeFileSync(leaf, "{}");
    await expect(verify()).rejects.toThrow("rebind-checkpoint");
    renameSync(leaf, `${leaf}.saved`);
    renameSync(destination, `${destination}.saved`);
    mkdirSync(destination);
    await expect(verify()).rejects.toThrow("rebind-pin");
    renameSync(`${destination}.saved`, destination);
    expect(await verify()).toMatchObject({ phase: "prepared" });
    renameSync(alias, `${alias}.saved`);
    symlinkSync("game-coordinator", alias);
    await expect(perform("activate", preparedSha256)).rejects.toThrow("rebind-pin");
    expect(readFileSync(loadLayout(to).registryFile)).toEqual(registry);
  });

  it("activates unchanged checkpoint aliases and refuses absolute, escaping or chained targets", async () => {
    const { from, layout, perform, prepare, to } = await moveFixture();
    const registry = readFileSync(layout.registryFile);
    const handoffs = join(from, "var/handoffs");
    const alias = join(handoffs, "game-dev");
    const destination = join(handoffs, "game-coordinator");
    mkdirSync(destination, { recursive: true });
    symlinkSync("game-coordinator", join(handoffs, "chain"));
    symlinkSync(destination, alias);
    await expect(prepare()).rejects.toThrow("rebind-checkpoint-alias");
    renameSync(alias, `${alias}.absolute`);
    symlinkSync(relative(handoffs, dirname(from)), alias);
    await expect(prepare()).rejects.toThrow("rebind-checkpoint-alias");
    renameSync(alias, `${alias}.external`);
    symlinkSync("chain", alias);
    await expect(prepare()).rejects.toThrow("rebind-directory");
    renameSync(alias, `${alias}.chained`);
    symlinkSync("game-coordinator", alias);
    const { preparedSha256 } = await prepare();
    renameSync(from, to);
    expect(await perform("activate", preparedSha256)).toMatchObject({ phase: "active" });
    expect(await perform("verify", preparedSha256)).toMatchObject({ phase: "active" });
    expect(readFileSync(loadLayout(to).registryFile)).toEqual(registry);
  });

  it("preserves the original selection approval and refuses any post-selection rebind", async () => {
    const { data, from, perform, prepare, to } = await moveFixture();
    const { preparedSha256 } = await prepare();
    renameSync(from, to);
    await perform("activate", preparedSha256);
    const request = { ...data.request, root: to };
    const result = await runRoleCutoverV1({ current: () => data.drained }, request, {
      kind: "select",
    });
    expect(result).toMatchObject({
      phase: "selected",
      sourceHead: data.approved.head,
      registryRevision: 69,
    });
    expect(
      await runRoleCutoverV1({ current: () => data.active }, request, { kind: "verify" }),
    ).toMatchObject({ head: data.approved.head });
    await expect(perform("activate", preparedSha256)).rejects.toThrow();
  });

  it("allows exact cancellation only after moving back and retains the held admission", async () => {
    const { from, layout, perform, prepare, request, to } = await moveFixture();
    const file = join(request.directory, "admission.json");
    const held = readFileSync(file);
    const { preparedSha256 } = await prepare();
    renameSync(from, to);
    await expect(perform("cancel", preparedSha256)).rejects.toThrow("rebind-phase");
    renameSync(to, from);
    await expect(perform("cancel", digest("wrong"))).rejects.toThrow("rebind-pin");
    const result = await perform("cancel", preparedSha256);
    expect(result.phase).toBe("cancelled");
    expect(await perform("cancel", preparedSha256)).toEqual(result);
    expect(readFileSync(file)).toEqual(held);
    await expect(prepare()).rejects.toThrow("rebind-cancelled");
    appendFileSync(layout.registryFile, " ");
    await expect(prepare()).rejects.toThrow("rebind-cancelled");
    const store = Store.readLayout(TEST_CONTEXT, layout, "inspect")!;
    expect(store.verify().head).toEqual(result.head);
    store.close();
  });

  it("rejects copies, duplicate originals, reversed activation and lost external custody", async () => {
    const { from, perform, prepare, to, witness } = await moveFixture();
    const { preparedSha256 } = await prepare();
    cpSync(from, to, { recursive: true });
    await expect(perform("activate", preparedSha256)).rejects.toThrow("rebind-location");
    const parked = `${from}-parked`;
    renameSync(from, parked);
    await expect(perform("activate", preparedSha256)).rejects.toThrow("rebind-pin");
    renameSync(to, `${to}-copy`);
    renameSync(parked, to);
    witness.unknowns.push("external");
    await expect(perform("activate", preparedSha256)).rejects.toThrow("rebind-custody");
    witness.unknowns.pop();
    await perform("activate", preparedSha256);
    cpSync(`${to}-copy`, from, { recursive: true });
    expect(() => Store.forLayout(TEST_CONTEXT, loadLayout(from))).toThrow("rebind-incomplete");
    expect(() => Store.forLayout(TEST_CONTEXT, loadLayout(to))).toThrow("rebind-binding");
    renameSync(from, `${from}-duplicate`);
    renameSync(to, from);
    await expect(perform("cancel", preparedSha256)).rejects.toThrow("rebind-forward-only");
    expect(() => Store.forLayout(TEST_CONTEXT, loadLayout(from))).toThrow("rebind-binding");
  });

  it("refuses stale inputs, extra worktrees and pending journal publication", async () => {
    const { data, from, layout, perform, prepare, request, to } = await moveFixture();
    const pending = join(
      tailPath(storePath(layout), data.approved.selection),
      "journal",
      ".prepare.json",
    );
    writeFileSync(pending, "unchanged");
    await expect(prepare()).rejects.toThrow("journal-prepared");
    expect(readFileSync(pending, "utf8")).toBe("unchanged");
    renameSync(pending, `${pending}.saved`);
    const { preparedSha256 } = await prepare();
    const verify = () => perform("verify", preparedSha256);
    for (const file of [
      layout.registryFile,
      layout.configFile,
      layout.routeFile,
      join(layout.varDir, "work-protocol.json"),
      join(layout.varDir, "coordination-authority.json"),
      join(storePath(layout), "source-fence.json"),
      request.approval.file,
    ]) {
      const bytes = readFileSync(file);
      appendFileSync(file, " ");
      // eslint-disable-next-line no-await-in-loop
      await expect(verify()).rejects.toThrow();
      writeFileSync(file, bytes);
    }
    git(from, "worktree", "add", "--detach", `${to}-linked`, "HEAD");
    await expect(verify()).rejects.toThrow("rebind-linked-worktrees");
  });
});
