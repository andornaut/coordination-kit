import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";

import { expect, it, vi } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK } from "../../core/cli/io.ts";
import { gameLayout } from "../../core/configuration/layout.ts";
import { clockAt, TEST_CONTEXT, writeFixtureJson } from "../../core/testFixtures.ts";
import { deliverReview } from "../../review/deliver.ts";
import { legacyReviewResultsDir, reviewResultsDir } from "../../review/resultReceipt.ts";
import { Store } from "../../store/db.ts";
import {
  listHolds,
  listQuestions,
  openQuestion,
  releaseHold,
  setHold,
} from "../../store/decisions/questions.ts";
import { canonicalJson, sha256 } from "../../store/eventCodec.ts";
import type { CheckpointHead } from "../../store/files/compaction/checkpoint.ts";
import { readFileJournalFence, readFileJournalReservation } from "../../store/files/journal.ts";
import { busEventId, CURSOR_FILE, ingestEvents, LOG_FILE } from "../../store/ingest.ts";
import {
  closeMessage,
  messageStatus,
  retainMessage,
  sendMessage,
} from "../../store/messages/messages.ts";
import { recordSession } from "../../store/sessions/handoffs.ts";
import { ART, COORDINATOR, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { StoreError } from "../../store/types.ts";
import {
  blockWork,
  readWorkRecord,
  retainWorkItem,
  startWork,
} from "../../store/work-records/work.ts";

vi.setConfig({ testTimeout: 15_000 });

const COORDINATOR_ACTOR = { nativeId: COORDINATOR, role: "game-coordinator" };
const OWNER = { nativeId: TECH, role: `${GAME}/tech` };
const ARTIST = { nativeId: ART, role: `${GAME}/art` };
const RETAINED = "00000000-0000-4000-8000-000000000001";
const UNCONFIRMED = "00000000-0000-4000-8000-000000000002";
const RETIRED = "00000000-0000-4000-8000-000000000003";
const RETIRED_LATER = "00000000-0000-4000-8000-000000000004";
const RETIRED_BODY = "Body eligible for retirement";
const RETIRED_LATER_BODY = "Live through the first prune, then retired";
const WORK = { id: "archie-0001", repository: GAME };
const BLOCK = { owner: ARTIST.role, reason: "Waiting for the capture", ref: WORK };
const AT = "2026-11-18T15:00:00.000Z";
const START = Date.parse("2026-11-18T15:30:00Z") / 1000;
const BUS_ID = busEventId(GAME, "runner.started", "reset-rehearsal");
const REVIEW_LINK = "review-retention-overdue";
const APPROVAL = ["--approval", "decision-1"];

function activeState(store: Store) {
  return {
    blocked: readWorkRecord(store, WORK),
    bus: store.eventByKey(`bus.event:${BUS_ID}`),
    holds: listHolds(store),
    questions: listQuestions(store),
    retained: messageStatus(store, RETAINED, true),
    route: store.index.get("review_retention_routes", [RETAINED]),
    unconfirmed: messageStatus(store, UNCONFIRMED, true),
  };
}

function session(store: Store, key: string) {
  return recordSession(store, OWNER, { cwd: "/fixture", harness: "claude", key, version: "3.4.4" });
}

function overdueRoutes(store: Store) {
  return store.index
    .rows("messages")
    .filter((row) => row.to_role === ARTIST.role && String(row.links).includes(REVIEW_LINK));
}

async function fixture({ copyRestore = true } = {}) {
  const { base, layout, root } = storeFixture();
  writeFixtureJson(join(layout.varDir, "work-protocol.json"), {
    schema: 2,
    stateRoot: join(base, "external-state"),
  });
  writeFixtureJson(layout.routeFile, {
    host: GAME,
    schema: 2,
    state: "active",
    targets: [OWNER.role],
  });
  const game = gameLayout(layout, GAME);
  const context = { ...TEST_CONTEXT, clock: clockAt(AT), env: {}, layout };
  const use = <T>(action: (store: Store) => T): T => {
    const store = Store.forLayout(context, layout);
    try {
      return action(store);
    } finally {
      store.close();
    }
  };

  use((store) => {
    sendMessage(store, COORDINATOR_ACTOR, {
      body: "Source of a live dependency",
      id: RETAINED,
      intent: "queue",
      to: OWNER.role,
    });
    retainMessage(store, OWNER, RETAINED, {
      nextBoundary: "Next scheduled review",
      owner: ARTIST.role,
      reason: BLOCK.reason,
    });
    store.append({
      actor: COORDINATOR_ACTOR,
      key: `msg.imported:${UNCONFIRMED}`,
      kind: "msg.imported",
      payload: {
        body: "Source of an uncertain legacy delivery",
        id: UNCONFIRMED,
        links: [],
        state: "sent",
        to: OWNER.role,
        unconfirmed: true,
      },
    });
    sendMessage(store, COORDINATOR_ACTOR, {
      body: RETIRED_BODY,
      id: RETIRED,
      intent: "queue",
      to: OWNER.role,
    });
    closeMessage(store, OWNER, RETIRED);
    startWork(store, OWNER, { owner: OWNER.role, parent: null, ref: WORK });
    blockWork(store, OWNER, BLOCK);
    openQuestion(store, OWNER, {
      id: "capture-question",
      message: RETAINED,
      title: "Which capture should verify this work?",
      work: WORK.id,
    });
    setHold(store, OWNER, {
      id: "capture-hold",
      reason: "Preserve the verification boundary",
      scope: `work:${WORK.id}`,
    });
  });

  mkdirSync(game.busDir, { recursive: true });
  const log = join(game.busDir, LOG_FILE);
  writeFileSync(
    log,
    `${JSON.stringify({
      at: AT,
      detail: null,
      game: GAME,
      id: BUS_ID,
      key: "reset-rehearsal",
      kind: "runner",
      schema: 1,
      sha: null,
      status: null,
      type: "runner.started",
      work: null,
    })}\n`,
  );
  expect(await ingestEvents(context, game)).toMatchObject({ delivered: 1, ingested: 1 });
  const review = (slot: number) => deliverReview(context, layout, game, slot);
  await review(START);
  await review(START + 3600);
  use((store) => {
    const routes = overdueRoutes(store);
    expect(routes).toHaveLength(1);
    closeMessage(store, ARTIST, String(routes[0]!.id));
  });

  const target = join(layout.varDir, "coordination");
  const restore = join(base, "independent-restore");
  const receipt = join(base, "reset-receipt.json");
  const selection = join(base, "reset-selection.json");
  if (copyRestore) {
    cpSync(target, restore, { recursive: true });
  }
  const restoreArgs = ["--restore", restore];
  const run = async (...args: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: base,
        env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
        err: (text) => (err += text),
        out: (text) => (out += text),
      },
      ["--root", root, "store", ...args],
    );
    return { code, err, out };
  };
  const json = async <T>(...args: string[]): Promise<T> => {
    const result = await run(...args);
    expect(result.code, result.err).toBe(EXIT_OK);
    return JSON.parse(result.out) as T;
  };
  const plan = () =>
    json<{
      planSha256: string;
      cursors: string;
      proof: { head: CheckpointHead; stateEquivalent: boolean };
      retirement: { digest: string; files: { path: string; sha256: string }[] };
    }>("history", "reset", "plan", ...restoreArgs);
  const prepare = (planSha256: string) =>
    json<{ receiptSha256: string }>(
      "history",
      "reset",
      "prepare",
      ...restoreArgs,
      "--plan-sha256",
      planSha256,
      "--receipt",
      receipt,
    );

  return {
    activate: (digest: string) => [
      "history",
      "reset",
      "activate",
      ...restoreArgs,
      "--receipt",
      receipt,
      "--receipt-sha256",
      digest,
      ...APPROVAL,
    ],
    base,
    context,
    cursor: join(game.busDir, CURSOR_FILE),
    game,
    json,
    log,
    plan,
    prepare,
    restore,
    review,
    run,
    selection,
    target,
    use,
    retire: (digest: string) => [
      "history",
      "reset",
      "retire",
      ...restoreArgs,
      "--receipt",
      receipt,
      "--receipt-sha256",
      digest,
      "--selection",
      selection,
    ],
  };
}

it("resumes a selected reset and verifies live state after physical retirement", async () => {
  const test = await fixture();
  const original = Store.forLayout(test.context, test.context.layout);
  try {
    const activeBefore = activeState(original);
    expect(activeBefore).toMatchObject({
      blocked: { block: { owner: ARTIST.role, reason: BLOCK.reason } },
      holds: [{ id: "capture-hold", state: "active" }],
      questions: [
        {
          id: "capture-question",
          message: { id: RETAINED, bodySha256: sha256("Source of a live dependency") },
          state: "pending",
        },
      ],
      retained: { body: "Source of a live dependency", state: "retained" },
      route: { owner: ARTIST.role },
      unconfirmed: { body: "Source of an uncertain legacy delivery", unconfirmed: true },
    });
    expect(activeBefore.bus?.payload.id).toBe(BUS_ID);
    expect(messageStatus(original, RETIRED, true).body).toBe(RETIRED_BODY);
    const cursorBefore = readFileSync(test.cursor);
    const logBefore = readFileSync(test.log);
    const reviewPath = join(test.base, "external-state", "review-deliver", GAME, `${START}.json`);
    const reviewBefore = readFileSync(reviewPath);
    expect(JSON.parse(reviewBefore.toString("utf8"))).toMatchObject({ schema: 2 });
    const previousReview = await test.review(START);
    const plan = await test.plan();
    expect(plan.proof).toMatchObject({ head: original.head(), stateEquivalent: true });
    expect(plan.retirement.files.some(({ path }) => path.includes("journal/batches/"))).toBe(true);
    const { receiptSha256 } = await test.prepare(plan.planSha256);
    expect(await test.run(...test.activate("0".repeat(64)))).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("generation-reset-receipt-mismatch"),
      out: "",
    });
    expect(readFileJournalFence(test.target)).toBeUndefined();

    const selected = await test.json<{ selection: { head: CheckpointHead } }>(
      ...test.activate(receiptSha256),
    );
    expect(selected.selection.head).toEqual(original.head());
    expect(await test.json(...test.activate(receiptSha256))).toEqual(selected);
    writeFixtureJson(test.selection, selected);
    expect(() => session(original, "must-not-write-in-old-journal")).toThrow(StoreError);
    test.use((store) => {
      expect(activeState(store)).toEqual(activeBefore);
      expect(session(store, "first-selected-writer").seq).toBe(plan.proof.head.seq + 1);
    });

    const retire = test.retire(receiptSha256);
    const preview = await test.json<{ retirementSha256: string }>(...retire);
    expect(preview).toMatchObject({
      kind: "file-history-retirement",
      manifestDigest: plan.retirement.digest,
    });
    const assertPhysicalCopies = () => {
      for (const { path, sha256: digest } of plan.retirement.files) {
        expect(sha256(readFileSync(join(test.target, path)))).toBe(digest);
        expect(sha256(readFileSync(join(test.restore, path)))).toBe(digest);
      }
    };
    assertPhysicalCopies();
    expect(
      await test.run(...retire, "--apply", ...APPROVAL, "--retirement-sha256", "0".repeat(64)),
    ).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("generation-retirement-plan-changed"),
      out: "",
    });
    assertPhysicalCopies();

    const apply = [
      ...retire,
      "--apply",
      ...APPROVAL,
      "--retirement-sha256",
      preview.retirementSha256,
    ];
    expect(await test.json(...apply)).toMatchObject({
      alreadyAbsent: 0,
      removed: plan.retirement.files.length,
    });
    expect(await test.json(...apply)).toMatchObject({
      alreadyAbsent: plan.retirement.files.length,
      removed: 0,
    });
    for (const { path, sha256: digest } of plan.retirement.files) {
      expect(existsSync(join(test.target, path))).toBe(false);
      expect(sha256(readFileSync(join(test.restore, path)))).toBe(digest);
    }
    expect(readFileSync(test.cursor)).toEqual(cursorBefore);
    expect(readFileSync(test.log)).toEqual(logBefore);
    expect(await test.review(START)).toEqual(previousReview);
    expect(readFileSync(reviewPath)).toEqual(reviewBefore);

    test.use((store) => {
      expect(activeState(store)).toEqual(activeBefore);
      expect(messageStatus(store, RETIRED, true)).toMatchObject({
        bodyExpired: true,
        state: "handled",
      });
      expect(messageStatus(store, RETIRED, true)).not.toHaveProperty("body");
      const head = store.head();
      expect(blockWork(store, OWNER, BLOCK).duplicate).toBe(true);
      expect(store.head()).toEqual(head);
    });
    expect(await ingestEvents(test.context, test.game)).toMatchObject({
      delivered: 0,
      ingested: 0,
    });
    rmSync(test.cursor);
    expect(await ingestEvents(test.context, test.game)).toMatchObject({
      delivered: 0,
      ingested: 1,
    });
    await test.review(START + 7200);
    test.use((store) => {
      expect(activeState(store)).toEqual(activeBefore);
      expect(overdueRoutes(store)).toHaveLength(1);
      expect(store.events({ kinds: ["bus.event"] })).toHaveLength(1);
      expect(store.events({ kinds: ["work.blocked"] })).toHaveLength(1);
      expect(
        store.eventByKey(`review.brief:${GAME}:${START + 7200}`)?.payload.exceptions,
      ).toContainEqual(expect.objectContaining({ id: RETAINED, kind: "retention-overdue" }));
    });
  } finally {
    original.close();
  }
});

it("accepts the legacy reset digest until workspace receipt bytes enter custody", async () => {
  const test = await fixture();
  const { layout } = test.context;
  const current = reviewResultsDir(layout, test.game);
  const legacy = legacyReviewResultsDir(test.game);
  const names = [`${START}.json`, `${START + 3600}.json`];
  for (const name of names) {
    renameSync(join(current, name), join(legacy, name));
  }
  const oldRows = Object.keys(layout.config.games)
    .sort()
    .map((id) => ({
      cursor: id === GAME ? sha256(readFileSync(test.cursor)) : null,
      id,
      outbox: id === GAME ? sha256(readFileSync(test.log)) : null,
      review:
        id === GAME ? names.map((name) => [name, sha256(readFileSync(join(legacy, name)))]) : [],
    }));
  const plan = await test.plan();
  expect(plan.cursors).toBe(sha256(canonicalJson(oldRows)));
  const { receiptSha256 } = await test.prepare(plan.planSha256);
  const activate = test.activate(receiptSha256);
  const name = names[0]!;
  cpSync(join(legacy, name), join(current, name));
  expect(await test.run(...activate)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("generation-reset-cursors-changed"),
  });
  rmSync(join(current, name));
  const selected = await test.json(...activate);
  expect(await test.json(...activate)).toEqual(selected);
  expect(await test.review(START)).toMatchObject({ status: "delivered" });
  expect(existsSync(join(current, name))).toBe(false);
});

it("refuses changed cursor custody or a journal append after an exact reset receipt", async () => {
  const test = await fixture();
  const plan = await test.plan();
  const { receiptSha256 } = await test.prepare(plan.planSha256);
  const activate = test.activate(receiptSha256);
  const cursor = readFileSync(test.cursor);
  writeFileSync(test.cursor, Buffer.concat([cursor, Buffer.from("\n")]));
  expect(await test.run(...activate)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("generation-reset-cursors-changed"),
    out: "",
  });
  writeFileSync(test.cursor, cursor);
  const receipt = join(reviewResultsDir(test.context.layout, test.game), `${START}.json`);
  const bytes = readFileSync(receipt);
  writeFileSync(receipt, Buffer.concat([bytes, Buffer.from("\n")]));
  expect(await test.run(...activate)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("generation-reset-cursors-changed"),
    out: "",
  });
  writeFileSync(receipt, bytes);
  const later = test.use((store) => {
    session(store, "append-after-approval");
    return store.head();
  });
  const result = await test.run(...activate);
  expect(result).toMatchObject({ code: EXIT_INVALID, out: "" });
  expect(result.err).toContain("checkpoint-source-head-changed");
  expect(readFileJournalFence(test.target)).toBeUndefined();
  expect(readFileJournalReservation(test.target)).toBeUndefined();
  expect(test.use((store) => store.head())).toEqual(later);
});

function fileInventory(root: string) {
  return new Map(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name, parentPath }) => {
        const path = join(parentPath, name);
        return [relative(root, path), sha256(readFileSync(path))];
      }),
  );
}

it("prunes without a restore copy and resumes the same approval after partial retirement", async () => {
  const test = await fixture({ copyRestore: false });
  test.use((store) => {
    sendMessage(store, COORDINATOR_ACTOR, {
      body: RETIRED_LATER_BODY,
      id: RETIRED_LATER,
      intent: "queue",
      to: OWNER.role,
    });
  });
  const cursor = readFileSync(test.cursor);
  const log = readFileSync(test.log);
  const before = fileInventory(test.base);
  const externalPaths = (inventory: ReadonlyMap<string, string>) =>
    [...inventory]
      .filter(([path]) => !path.startsWith(`${relative(test.base, test.target)}/`))
      .sort();
  const oldBatches = readdirSync(join(test.target, "journal", "batches"))
    .sort()
    .map((file) => join(test.target, "journal", "batches", file));
  expect(oldBatches.length).toBeGreaterThan(2);

  const original = Store.forLayout(test.context, test.context.layout);
  try {
    const activeBefore = activeState(original);
    expect(activeBefore).toMatchObject({
      blocked: { block: { owner: ARTIST.role, reason: BLOCK.reason } },
      holds: [{ id: "capture-hold", state: "active" }],
      questions: [
        {
          id: "capture-question",
          message: { id: RETAINED, bodySha256: sha256("Source of a live dependency") },
          state: "pending",
        },
      ],
      retained: { body: "Source of a live dependency", state: "retained" },
      route: { owner: ARTIST.role },
      unconfirmed: { unconfirmed: true },
    });
    expect(messageStatus(original, RETIRED, true).body).toBe(RETIRED_BODY);
    const plan = await test.json<{ plan: { retirementFiles: number }; planSha256: string }>(
      "history",
      "prune",
    );
    expect(plan).toMatchObject({
      budget: { admitted: true, limitBytes: 10_000_000_000 },
      kind: "file-history-prune",
      plan: {
        baseHead: original.head(),
        proof: { stateEquivalent: true },
        retirementFiles: expect.any(Number),
      },
      planSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      schema: 1,
    });
    expect(JSON.stringify(plan)).not.toContain(RETIRED_BODY);
    expect(JSON.stringify(plan)).not.toContain("journal/batches/");
    expect(fileInventory(test.base)).toEqual(before);
    expect(existsSync(test.restore)).toBe(false);

    const apply = ["history", "prune", "--apply", ...APPROVAL, "--plan-sha256", plan.planSha256];
    expect(await test.run(...apply.slice(0, -1), "0".repeat(64))).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("history-prune-plan-changed"),
      out: "",
    });
    expect(fileInventory(test.base)).toEqual(before);

    const unlink = fs.unlinkSync;
    let removed = 0;
    const fault = vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
      if (oldBatches.includes(String(path))) {
        if (removed === 1) {
          throw new StoreError("rehearsal-interruption");
        }
        removed += 1;
      }
      return unlink(path);
    });
    syncBuiltinESMExports();
    try {
      expect(await test.run(...apply)).toMatchObject({
        code: EXIT_INVALID,
        err: expect.stringContaining("rehearsal-interruption"),
        out: "",
      });
    } finally {
      fault.mockRestore();
      syncBuiltinESMExports();
    }

    expect(removed).toBe(1);
    expect(oldBatches.filter((path) => !existsSync(path))).toHaveLength(1);
    expect(readFileJournalFence(test.target)).toBeDefined();
    expect(() => session(original, "stale-prune-writer")).toThrow(StoreError);
    test.use((store) => {
      expect(activeState(store)).toEqual(activeBefore);
      expect(messageStatus(store, RETIRED_LATER, true).body).toBe(RETIRED_LATER_BODY);
      expect(session(store, "pruned-authority-writer").seq).toBe(original.head().seq + 1);
    });
    expect(
      await test.run(
        "history",
        "prune",
        "--apply",
        "--approval",
        "decision-other",
        "--plan-sha256",
        plan.planSha256,
      ),
    ).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("history-prune-approval-invalid"),
      out: "",
    });
    expect(oldBatches.filter((path) => !existsSync(path))).toHaveLength(1);
    const result = await test.json(...apply);
    expect(result).toMatchObject({
      kind: "file-history-prune",
      planSha256: plan.planSha256,
      result: { alreadyAbsent: expect.any(Number), removed: expect.any(Number) },
    });
    expect(JSON.stringify(result)).not.toContain("journal/batches/");
    expect(oldBatches.filter((path) => existsSync(path))).toEqual([]);
    const after = fileInventory(test.base);
    expect(await test.json(...apply)).toEqual(result);
    expect(fileInventory(test.base)).toEqual(after);
    expect([...after.keys()].filter((path) => path.endsWith("history-prune-intent.json"))).toEqual(
      [],
    );
    expect(externalPaths(after)).toEqual(externalPaths(before));
    expect(
      [...after.keys()].filter((file) =>
        readFileSync(join(test.base, file)).includes(RETIRED_BODY),
      ),
    ).toEqual([]);
    expect(existsSync(test.restore)).toBe(false);
    expect(readFileSync(test.cursor)).toEqual(cursor);
    expect(readFileSync(test.log)).toEqual(log);

    test.use((store) => {
      expect(activeState(store)).toEqual(activeBefore);
      expect(messageStatus(store, RETIRED, true)).toMatchObject({
        bodyExpired: true,
        state: "handled",
      });
      expect(messageStatus(store, RETIRED, true)).not.toHaveProperty("body");
      const head = store.head();
      expect(blockWork(store, OWNER, BLOCK).duplicate).toBe(true);
      expect(store.head()).toEqual(head);
    });

    test.use((store) => closeMessage(store, OWNER, RETIRED_LATER));
    const later = await test.json<{ planSha256: string }>("history", "prune");
    expect(later.planSha256).not.toBe(plan.planSha256);
    await test.json("history", "prune", "--apply", ...APPROVAL, "--plan-sha256", later.planSha256);
    test.use((store) => {
      expect(activeState(store)).toEqual(activeBefore);
      for (const id of [RETIRED, RETIRED_LATER]) {
        expect(messageStatus(store, id, true)).toMatchObject({
          bodyExpired: true,
          state: "handled",
        });
        expect(messageStatus(store, id, true)).not.toHaveProperty("body");
      }
    });
    expect(
      [...fileInventory(test.base).keys()].filter((file) =>
        readFileSync(join(test.base, file)).includes(RETIRED_LATER_BODY),
      ),
    ).toEqual([]);

    rmSync(test.cursor);
    expect(await ingestEvents(test.context, test.game)).toMatchObject({
      delivered: 0,
      ingested: 1,
    });
    await test.review(START + 7200);
    test.use((store) => {
      expect(activeState(store)).toEqual(activeBefore);
      expect(overdueRoutes(store)).toHaveLength(1);
      expect(store.events({ kinds: ["bus.event"] })).toHaveLength(1);
      expect(store.events({ kinds: ["work.blocked"] })).toHaveLength(1);
    });
  } finally {
    original.close();
  }
});

it("retires only an exact legacy body while preserving the live work retention", async () => {
  const test = await fixture({ copyRestore: false });
  const id = RETIRED_LATER;
  const body = RETIRED_LATER_BODY;
  const digest = sha256(body);
  const proof = test.use((store) => {
    store.append({
      actor: COORDINATOR_ACTOR,
      key: `msg.imported:${id}`,
      kind: "msg.imported",
      payload: {
        body,
        bodySha256: digest,
        id,
        intent: "queue",
        links: [],
        state: "handled",
        to: OWNER.role,
      },
    });
    retainWorkItem(store, COORDINATOR_ACTOR, {
      entry: "adoption",
      nextBoundary: "next scheduled review",
      owner: ARTIST.role,
      reason: `Historical adoption remains unknown. See message:${id}.`,
      ref: WORK,
      source: "approval-ledger",
    });
    const event = store.events({ kinds: ["work.retained"] }).at(-1)!;
    return { event, work: readWorkRecord(store, WORK) };
  });
  const spec = `${id}:${digest}:${proof.event.seq}:${proof.event.hash}`;
  const args = ["history", "prune", "--retire-retained-body", spec];
  const wrongHash = `${spec.slice(0, -64)}${"0".repeat(64)}`;
  expect(await test.run(...args.slice(0, -1), wrongHash)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("history-prune-retained-body-proof-mismatch"),
  });
  const holdId = "independent-source";
  test.use((store) =>
    setHold(store, OWNER, {
      id: holdId,
      reason: `See message:${id}.`,
      scope: "role",
    }),
  );
  expect(await test.run(...args)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("history-prune-retained-body-still-protected"),
  });
  test.use((store) => releaseHold(store, OWNER, holdId));
  const plan = await test.json<{ planSha256: string }>(...args);
  expect(plan).toMatchObject({
    plan: { proof: { retiredMessages: 1, retiredTransport: 0, stateEquivalent: true } },
  });
  await test.json(...args, "--apply", ...APPROVAL, "--plan-sha256", plan.planSha256);
  test.use((store) => {
    const retired = messageStatus(store, id, true);
    expect(retired).toMatchObject({ bodySha256: digest, id, state: "handled" });
    expect(retired.body).toBeUndefined();
    expect(messageStatus(store, RETIRED, true).body).toBe(RETIRED_BODY);
    expect(store.eventByKey(proof.event.key)).toEqual(proof.event);
    expect(readWorkRecord(store, WORK)).toEqual(proof.work);
  });
});

it("refuses an in-place prune before staging when storage is full or its plan is stale", async () => {
  const test = await fixture({ copyRestore: false });
  const plan = await test.json<{ planSha256: string }>("history", "prune");
  const apply = ["history", "prune", "--apply", ...APPROVAL, "--plan-sha256", plan.planSha256];
  const before = fileInventory(test.base);
  const available = fs.statfsSync(test.target, { bigint: true });
  const full = vi.spyOn(fs, "statfsSync").mockReturnValueOnce({ ...available, bavail: 0n });
  syncBuiltinESMExports();
  try {
    expect(await test.run(...apply)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("history-prune-storage-limit"),
      out: "",
    });
  } finally {
    full.mockRestore();
    syncBuiltinESMExports();
  }
  expect(fileInventory(test.base)).toEqual(before);

  test.use((store) => session(store, "append-after-prune-preview"));
  const appended = fileInventory(test.base);
  expect(await test.run(...apply)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("history-prune-plan-changed"),
    out: "",
  });
  expect(fileInventory(test.base)).toEqual(appended);
});
