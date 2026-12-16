import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { main } from "../cli.ts";
import { appLayout } from "../core/configuration/layout.ts";
import * as durable from "../core/files/durable.ts";
import { TEST_CLOCK, TEST_CONTEXT, writeFixtureJson } from "../core/testFixtures.ts";
import { updateRegistry } from "../registry/store.ts";
import { Store, storePath } from "../store/db.ts";
import { COORDINATOR, GAME, storeFixture } from "../store/testStore.ts";

const SOURCE = "game-coordinator";
const TARGET = "app-coordinator";
const SCAN = ["role", "rename", SOURCE, TARGET, "--dry-run"];

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((path) => {
      const { mtimeMs, size } = lstatSync(join(root, path));
      return { mtimeMs, path, size };
    });
}

async function run(root: string, ...args: string[]) {
  let out = "",
    err = "";
  const code = await main(
    {
      cwd: root,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      err: (value) => (err += value),
      out: (value) => (out += value),
    },
    args,
  );
  return { code, err, out };
}

describe("ordinary role rename", () => {
  it("keeps pending work on the same binding and routes it by the new public address", async () => {
    const { layout, root } = storeFixture();
    const target = "games-workspace";
    expect(
      (await run(root, "question", "open", "q-rename", "--title", "Keep this open")).code,
    ).toBe(0);
    const sent = await run(root, "msg", "send", "--to", SOURCE, "--body", "Original message");
    expect(sent.code, sent.err).toBe(0);
    const { id } = JSON.parse(sent.out).message;
    const head = () => {
      const store = Store.readLayout(TEST_CONTEXT, layout, "inspect")!;
      try {
        return store.verify().head;
      } finally {
        store.close();
      }
    };
    const before = head();
    const rename = ["role", "rename", SOURCE, target, "--apply", "--expect-revision"];
    expect((await run(root, ...rename, "0")).code).toBe(1);
    const applied = await run(root, ...rename, "1");
    expect(applied.code, applied.err).toBe(0);
    expect(JSON.parse(applied.out)).toMatchObject({
      publicName: target,
      revision: 2,
      storedRole: SOURCE,
    });
    expect(head()).toEqual(before);
    const session = await run(root, "session", "start");
    expect(session.code, session.err).toBe(0);
    expect(JSON.parse(session.out)).toMatchObject({ conversation: COORDINATOR, role: target });
    const inbox = await run(root, "msg", "inbox", "--role", target, "--include-body");
    expect(inbox.code, inbox.err).toBe(0);
    expect(JSON.parse(inbox.out)).toMatchObject({
      messages: [{ body: "Original message", id, to: target }],
      role: target,
    });
    expect((await run(root, "msg", "inbox", "--role", SOURCE, "--peek")).code).toBe(1);
    const questions = await run(root, "question", "list", "--role", target);
    expect(questions.code, questions.err).toBe(0);
    expect(JSON.parse(questions.out)).toMatchObject({
      questions: [{ id: "q-rename", role: target, state: "pending" }],
    });
  });
});

describe("read-only role rename preflight", () => {
  it("verifies the selected journal and inventories routes without writing or printing payloads", async () => {
    const { layout, root } = storeFixture();
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.operations[GAME] = { busOwner: SOURCE };
    });
    writeFixtureJson(layout.routeFile, {
      host: GAME,
      schema: 2,
      state: "active",
      targets: [`${GAME}/tech`],
    });
    expect((await run(root, "session", "start")).code).toBe(0);
    expect((await run(root, "question", "open", "q-1", "--title", "DO_NOT_PRINT")).code).toBe(0);
    const before = snapshot(layout.varDir);
    const result = await run(root, ...SCAN);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({
      blockers: [],
      canApply: false,
      dryRun: true,
      from: { busOwner: [GAME], registered: true, reviewRecipient: true, role: SOURCE },
      journal: {
        head: { seq: 2 },
        sourceReferences: { "events.actor": 2, "questions.role": 1, "sessions.role": 1 },
        targetReferences: {},
      },
      registryRevision: 2,
      to: { configured: false, registered: false, role: TARGET },
    });
    expect(result.out).not.toContain("DO_NOT_PRINT");
    expect(result.out).not.toContain(COORDINATOR);
    expect(snapshot(layout.varDir)).toEqual(before);
  });

  it("refuses a missing journal, an occupied destination and unreadable reports without creating state", async () => {
    const { layout, root } = storeFixture();
    mkdirSync(join(layout.handoffsDir, TARGET), { recursive: true });
    writeFileSync(appLayout(layout, GAME).configFile, "{");
    const before = snapshot(layout.varDir);
    const result = await run(root, ...SCAN);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({
      blockers: expect.arrayContaining([
        "journal-absent",
        "target-referenced",
        "reports-unavailable",
      ]),
      journal: null,
      unavailableReports: [GAME],
    });
    const conflict = await run(root, "role", "rename", SOURCE, `${GAME}/tech`, "--dry-run");
    expect(JSON.parse(conflict.out).blockers).toContain("target-configured");
    expect(snapshot(layout.varDir)).toEqual(before);
  });

  it("detects journal references even if the destination is no longer registered", async () => {
    const { layout, root } = storeFixture();
    expect((await run(root, "session", "start")).code).toBe(0);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      delete draft.roles[SOURCE];
    });
    const result = await run(root, "role", "rename", `${GAME}/tech`, SOURCE, "--dry-run");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({
      blockers: expect.arrayContaining(["target-history"]),
      journal: { targetReferences: { "events.actor": 1, "sessions.role": 1 } },
      to: { registered: false },
    });
  });

  it("reserves the runner key even without runner events", async () => {
    const { root } = storeFixture();
    expect((await run(root, "session", "start")).code).toBe(0);
    const result = await run(root, "role", "rename", SOURCE, "delivery-kit", "--dry-run");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out).blockers).toContain("target-reserved");
  });

  it("counts nested review references once per event and ignores opaque text", async () => {
    const { layout, root } = storeFixture();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const snapshots = [
      { native: { claudeRoles: [TARGET, TARGET] } },
      { wakePlan: [{ outstanding: null, role: TARGET }] },
      { exceptions: [{ retention: { owner: TARGET }, role: TARGET }] },
      { unread: [{ from: TARGET, to: SOURCE }] },
      { readyHandoffs: [{ parent: { owner: TARGET } }] },
      { policyHolds: [{ policy: { scope: `role:${TARGET}` } }] },
      { exceptions: [{ detail: TARGET, title: TARGET, labels: [TARGET] }] },
    ];
    for (const [slot, fields] of snapshots.entries()) {
      store.append({
        actor: { nativeId: null, role: "delivery-kit" },
        key: `review:${slot}`,
        kind: "review.brief",
        payload: { appId: GAME, messageId: `m-${slot}`, recipient: SOURCE, slot, ...fields },
      });
    }
    store.close();
    const result = await run(root, ...SCAN);
    expect(result.code, result.err).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({
      blockers: ["target-history"],
      canApply: false,
      journal: { targetReferences: { "events.roleReferences": 6 } },
    });
  });

  it.each(["truncated", "replaced"])(
    "detects a %s journal after replay cached the head",
    async (change) => {
      const { layout, root } = storeFixture();
      expect((await run(root, "session", "start")).code).toBe(0);
      const batches = join(storePath(layout), "journal", "batches");
      const replacement = join(root, "replacement");
      if (change === "replaced") {
        const other = Store.open(TEST_CLOCK, replacement);
        other.append({
          actor: { nativeId: null, role: null },
          key: "replacement",
          kind: "fixture.anchor",
          payload: {},
        });
        other.close();
      }
      const verify = Store.prototype.verify;
      const spy = vi.spyOn(Store.prototype, "verify").mockImplementationOnce(function (
        this: Store,
      ) {
        const result = verify.call(this);
        if (change === "replaced") {
          renameSync(join(storePath(layout), "journal"), join(root, "first-journal"));
          renameSync(join(replacement, "journal"), join(storePath(layout), "journal"));
        } else {
          renameSync(join(batches, readdirSync(batches)[0]!), join(root, "detached-batch"));
        }
        return result;
      });
      try {
        const result = await run(root, ...SCAN);
        expect(result.code, result.err).toBe(1);
        expect(JSON.parse(result.out)).toMatchObject({
          blockers: ["journal-changed"],
          canApply: false,
          journal: { head: { seq: 1 } },
        });
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each(["published", "unpublished"])("leaves a %s prepared batch untouched", async (state) => {
    const { layout, root } = storeFixture();
    expect((await run(root, "session", "start")).code).toBe(0);
    const journal = join(storePath(layout), "journal");
    const batches = join(journal, "batches");
    const batch = join(batches, readdirSync(batches)[0]!);
    const prepare = join(journal, ".prepare.json");
    if (state === "published") {
      linkSync(batch, prepare);
    } else {
      renameSync(batch, prepare);
    }
    const before = snapshot(layout.varDir);
    const sync = vi.spyOn(durable, "fsyncDirectory");
    try {
      const result = await run(root, ...SCAN);
      expect(sync).not.toHaveBeenCalled();
      expect(snapshot(layout.varDir)).toEqual(before);
      expect(result.code, result.err).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({
        blockers: ["journal-prepared"],
        canApply: false,
        journal: null,
      });
    } finally {
      sync.mockRestore();
    }
  });

  it("has no apply path and rejects malformed scopes before touching the workspace", async () => {
    for (const args of [
      SCAN.slice(0, -1),
      [...SCAN, "--apply"],
      ["role", "rename", SOURCE, SOURCE, "--dry-run"],
      ["role", "rename", SOURCE, "../invalid", "--dry-run"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await run("/nonexistent", ...args)).toMatchObject({ code: 2, out: "" });
    }
  });
});
