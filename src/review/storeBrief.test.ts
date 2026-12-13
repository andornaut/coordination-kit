import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { writeChannelStatus } from "../adapters/claude/channelStatus.ts";
import { wakeFilePath } from "../adapters/claude/wakeFile.ts";
import type { Collected, CollectRequest } from "../adapters/types.ts";
import { main } from "../cli.ts";
import { EXIT_OK } from "../core/cli/io.ts";
import { gameLayout, type Layout } from "../core/configuration/layout.ts";
import { stateRoot } from "../core/configuration/stateRoot.ts";
import { holdLock } from "../core/files/lock.ts";
import { systemGit } from "../core/git.ts";
import { clockAt, TEST_CLOCK, TEST_CONTEXT, TEST_HOST, TEST_NOW } from "../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../registry/store.ts";
import { legacyStorePath, Store } from "../store/db.ts";
import { setPolicyHold } from "../store/decisions/policyHolds.ts";
import {
  openQuestion,
  recordQuestionAnswer,
  releaseHold,
  setHold,
} from "../store/decisions/questions.ts";
import { fileAuthority } from "../store/files/authority.ts";
import {
  fileCheckpointQualifier,
  prepareFileCheckpoint,
  selectFileCheckpoint,
} from "../store/files/compaction/generation.ts";
import { qualifyGenerationReset } from "../store/files/compaction/generationResetProof.ts";
import {
  applyFileHistoryPrune,
  planFileHistoryPrune,
} from "../store/files/compaction/historyPrune.ts";
import {
  closeMessage,
  messageStatus,
  readInbox,
  retainMessage,
  sendMessage,
} from "../store/messages/messages.ts";
import { derivedId, storeNotice } from "../store/messages/notices.ts";
import { storeSend } from "../store/messages/service.ts";
import { recordSession } from "../store/sessions/handoffs.ts";
import { DELIVERY_KIT_ACTOR } from "../store/sessions/identity.ts";
import { ART, COORDINATOR, fakeCodex, GAME, storeFixture, TECH } from "../store/testStore.ts";
import { blockWork, finishWork, readyWork, startWork } from "../store/work-records/work.ts";
import { deliverReview } from "./deliver.ts";
import { coordinationEmit } from "./emit.ts";
import { legacyReviewResultsDir, reviewResultsDir } from "./resultReceipt.ts";
import {
  BRIEF_MAX_BYTES,
  BRIEF_MAX_LINES,
  type BriefException,
  composeBrief,
  showBrief,
  storeReview,
} from "./storeBrief.ts";

const TECH_ROLE = `${GAME}/tech`;
const SLOT = Date.parse("2026-11-18T15:30:00Z") / 1000;
const NEXT = SLOT + 3600;
const LATER = NEXT + 3600;
const SENDER = { CLAUDE_CODE_SESSION_ID: COORDINATOR };
const FULL_RECEIPT_CONTEXT = {
  ...TEST_CONTEXT,
  env: { COORDINATION_KIT_REVIEW_RESULT_REFERENCES: "0" },
};
const ACTOR = { nativeId: null, role: "game-coordinator" };

/** The seq of the wake file at `path`, or "absent". */
function wakeSeq(path: string): number | "absent" {
  return existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as { seq: number }).seq
    : "absent";
}

function deliverRecord(layout: Layout, game: ReturnType<typeof gameLayout>, slot: number): string {
  return join(reviewResultsDir(layout, game), `${slot}.json`);
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

const ART_ROLE = `${GAME}/art`;

/** A channel status file for `role` naming `conversation`, as `claude channel` writes it. */
function channelStatus(layout: Layout, role: string, conversation: string): boolean {
  return writeChannelStatus(layout, {
    argv: ["node", "cli.js"],
    conversation,
    distSha256: "0".repeat(64),
    pid: 4242,
    role,
    schema: 2,
    startedAt: "2026-11-18T15:00:00.000Z",
    version: "6.4.0",
  });
}

/** Each active Claude role's channel resolved to its binding, so only the case under test is reported. */
async function storeModeFixture(
  targets: readonly string[] = [TECH_ROLE],
): Promise<{ layout: Layout; root: string; base: string }> {
  const fixture = storeFixture();
  writeFileSync(
    fixture.layout.routeFile,
    JSON.stringify({ host: GAME, schema: 2, state: "active", targets }),
  );
  channelStatus(fixture.layout, "game-coordinator", COORDINATOR);
  channelStatus(fixture.layout, TECH_ROLE, TECH);
  await Promise.resolve();
  return fixture;
}

async function send(layout: Layout, count: number): Promise<void> {
  for (let n = 1; n <= count; n++) {
    // Each message is sent a second after the previous one.
    const sentAt = new Date(Date.parse(TEST_NOW) + n * 1000).toISOString();
    // eslint-disable-next-line no-await-in-loop
    await storeSend(
      { clock: clockAt(sentAt), env: SENDER, layout },
      {},
      { body: `Task ${n}.`, id: uuid(n), to: TECH_ROLE },
    );
  }
}

function briefs(
  layout: Layout,
): { id: string; body: string; from_role: string; to_role: string }[] {
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    return store.index
      .rows("messages")
      .filter(({ from_role }) => from_role === "delivery-kit")
      .sort((a, b) => Number(a.sent_seq) - Number(b.sent_seq))
      .map(({ body, from_role, id, to_role }) => ({
        body: body as string,
        from_role: from_role as string,
        id: id as string,
        to_role: to_role as string,
      }));
  } finally {
    store.close();
  }
}

it("reopens selected authority when compaction activates during the native survey", async () => {
  const { base, layout, root } = await storeModeFixture();
  execFileSync("git", ["-C", root, "init", "-q", "--initial-branch=main"]);
  writeFileSync(join(root, ".gitignore"), "/var/\n");
  writeFileSync(
    join(layout.varDir, "work-protocol.json"),
    JSON.stringify({ schema: 2, stateRoot: join(base, "prior-state") }),
  );
  const actor = { nativeId: COORDINATOR, role: "game-coordinator" };
  const source = Store.forLayout(TEST_CONTEXT, layout);
  const start = (store: Store, key: string) =>
    recordSession(store, actor, { harness: "claude", key, version: "4.1.0" });
  const cutoverHead = source.head();
  start(source, "anchor");
  source.close();

  const old = Store.forLayout(TEST_CONTEXT, layout);
  try {
    const expired = old.transaction(() => {
      const first = old.append({
        actor,
        key: "session.started:historical",
        kind: "session.started",
        payload: { ...actor, cwd: "/fixture", harness: "claude", version: "4.1.0" },
      }).event;
      for (let index = 0; index < 100; index++) {
        start(old, `recent-${index}`);
      }
      return first;
    });
    const target = join(layout.varDir, "coordination");
    const restored = join(base, "restored-journal");
    cpSync(target, restored, { recursive: true });
    const scope = {
      registeredGames: new Set([GAME]),
      registeredRoles: new Set([actor.role]),
      registryRevision: 1,
      verifiedEvidence: {
        head: old.head(),
        messageIds: new Set<string>(),
        registryRevision: 1,
        routineEventSequences: new Set([expired.seq]),
      },
    };
    const qualify = fileCheckpointQualifier(() => scope, cutoverHead);
    const prepared = prepareFileCheckpoint(target, restored, qualify);
    const collect = vi.fn(async (request: CollectRequest) => {
      await Promise.resolve();
      selectFileCheckpoint(target, restored, prepared, qualify);
      expect(() => old.transaction(() => {})).toThrow("journal-corrupt");
      return collectedFor(request);
    });

    const game = gameLayout(layout, GAME);
    const context = { clock: TEST_CLOCK, collect, env: {}, layout };
    const result = await storeReview(context, game, SLOT);
    expect(result.status).toBe("delivered");
    expect(await storeReview(context, game, SLOT)).toEqual(result);
    expect(collect).toHaveBeenCalledTimes(1);
    const id = derivedId("review-brief", GAME, SLOT);
    expect(showBrief(TEST_CONTEXT, layout, { game: GAME, slot: SLOT })).toMatchObject({
      messageId: id,
      result,
    });
    expect(briefs(layout)).toEqual([]);
  } finally {
    old.close();
  }
});

describe("stored review brief", () => {
  it("records idle slots without a durable notification or native wake on either harness", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const codex = fakeCodex(ART);
    const options = {
      ...TEST_CONTEXT,
      wakePorts: { connect: () => Promise.resolve(codex.client) },
    };
    const first = await deliverReview(options, layout, game, SLOT);
    expect(await deliverReview(options, layout, game, SLOT)).toEqual(first);
    await deliverReview(options, layout, game, NEXT);

    expect(briefs(layout)).toEqual([]);
    expect(codex.adds()).toHaveLength(0);
    expect(wakeSeq(wakeFilePath(layout, "game-coordinator"))).toBe("absent");
    expect(wakeSeq(wakeFilePath(layout, TECH_ROLE))).toBe("absent");
    for (const slot of [SLOT, NEXT]) {
      expect(showBrief(TEST_CONTEXT, layout, { game: GAME, slot })).toMatchObject({
        messageId: derivedId("review-brief", GAME, slot),
        unread: [],
        wakePlan: [],
      });
    }
  });

  it("keeps native queue observations separate from durable originals in the stored result", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const parent = { count: 2, observed: 2, pages: 1, reason: null, status: "complete" } as const;
    const collect = vi.fn((request: CollectRequest) =>
      Promise.resolve({
        ...collectedFor(request),
        native_queues: { [ART]: { parent, workers: {} } },
      }),
    );
    const context = { ...TEST_CONTEXT, collect, env: {} };
    await send(layout, 1);
    const first = await deliverReview(context, layout, game, SLOT);
    expect(await deliverReview(context, layout, game, SLOT)).toEqual(first);
    expect(collect).toHaveBeenCalledTimes(1);
    const record = showBrief(TEST_CONTEXT, layout, { game: GAME, slot: SLOT });
    expect(record.native.queues).toEqual(
      expect.arrayContaining([
        { conversation: ART, harness: "codex", parent, role: ART_ROLE, workers: {} },
        expect.objectContaining({
          harness: "claude",
          parent: expect.objectContaining({
            count: null,
            reason: "native_queue_harness_unsupported",
            status: "unavailable",
          }),
          role: TECH_ROLE,
        }),
      ]),
    );
    expect(record.unread).toEqual([expect.objectContaining({ id: uuid(1), to: TECH_ROLE })]);
    expect(record.counts).toMatchObject({ nativeQueues: { complete: 1, queued: 2 }, unread: 1 });
    expect(record.body).toContain("2 queued in complete reads");
    expect(record.body).toContain("Use msg inbox --peek");
  });

  it("stores one brief per (game, slot) and a repeated call returns the recorded result", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    await send(layout, 2);
    const result = await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT);
    const id = derivedId("review-brief", GAME, SLOT);
    expect(result).toEqual({
      detail: `brief ${id} stored for game-coordinator: 2 open, 2 exceptions`,
      reason: null,
      status: "delivered",
    });
    expect(brief(layout, SLOT)).toContain(
      "Open messages: 2 (unread 2, delivered awaiting disposition 0, retained 0)",
    );
    const wake = () => wakeSeq(wakeFilePath(layout, TECH_ROLE));
    expect(wake()).toBe(2);
    expect(JSON.parse(readFileSync(deliverRecord(layout, game, SLOT), "utf8"))).toMatchObject({
      briefHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      schema: 2,
    });
    expect(await deliverReview(FULL_RECEIPT_CONTEXT, layout, game, SLOT)).toEqual(result);
    expect(wake()).toBe(2);
    // Without the per-slot receipt the journal still answers.
    rmSync(deliverRecord(layout, game, SLOT));
    expect(await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT)).toEqual(result);
    expect(existsSync(deliverRecord(layout, game, SLOT))).toBe(true);
    expect(briefs(layout)).toEqual([]);
    expect(wake()).toBe(2);
    const nextResult = await deliverReview(FULL_RECEIPT_CONTEXT, layout, game, NEXT);
    expect(JSON.parse(readFileSync(deliverRecord(layout, game, NEXT), "utf8"))).toMatchObject({
      ...nextResult,
      schema: 1,
    });
  });

  it.each([1, 2])("reuses a legacy schema %i receipt without rewriting it", async (schema) => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const context = schema === 1 ? FULL_RECEIPT_CONTEXT : TEST_CONTEXT;
    const first = await deliverReview(context, layout, game, SLOT);
    const current = deliverRecord(layout, game, SLOT);
    const legacy = join(legacyReviewResultsDir(game), `${SLOT}.json`);
    expect(existsSync(legacy)).toBe(false);
    const saved = readFileSync(current);
    expect(JSON.parse(saved.toString())).toMatchObject({ schema });
    renameSync(current, legacy);
    expect(await deliverReview(TEST_CONTEXT, layout, game, SLOT)).toEqual(first);
    expect(readFileSync(legacy)).toEqual(saved);
    expect(existsSync(current)).toBe(false);
  });

  it("rejects conflicting receipts for the same app and slot", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const result = await deliverReview(FULL_RECEIPT_CONTEXT, layout, game, SLOT);
    const current = deliverRecord(layout, game, SLOT);
    const legacy = join(legacyReviewResultsDir(game), `${SLOT}.json`);
    const saved = readFileSync(current, "utf8");
    writeFileSync(legacy, saved);
    await expect(deliverReview(TEST_CONTEXT, layout, game, SLOT)).resolves.toEqual(result);
    writeFileSync(legacy, JSON.stringify({ ...JSON.parse(saved), detail: "Different result" }));
    await expect(deliverReview(TEST_CONTEXT, layout, game, SLOT)).rejects.toThrow(
      "conflicting review receipts",
    );
    expect(readFileSync(current, "utf8")).toBe(saved);
  });

  it("defers without writing while an older process holds the bus lock", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const legacy = legacyReviewResultsDir(game);
    mkdirSync(legacy, { recursive: true });
    const lock = holdLock(join(legacy, "deliver.lock"));
    try {
      expect(await deliverReview(TEST_CONTEXT, layout, game, SLOT)).toMatchObject({
        reason: "recipient-busy",
        status: "deferred",
      });
      expect(existsSync(deliverRecord(layout, game, SLOT))).toBe(false);
    } finally {
      lock.release();
    }
    expect(await deliverReview(TEST_CONTEXT, layout, game, SLOT)).toMatchObject({
      status: "delivered",
    });
  });

  it("fails closed when a recorded reference names different journal bytes", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const result = await deliverReview(TEST_CONTEXT, layout, game, SLOT);
    const path = deliverRecord(layout, game, SLOT);
    const reference = JSON.parse(readFileSync(path, "utf8"));
    const selected = Store.readLayout(TEST_CONTEXT, layout)!;
    try {
      expect(reference).toEqual({
        briefHash: selected.event(`review.brief:${GAME}:${SLOT}`)?.hash,
        game: GAME,
        kind: "review-deliver",
        schema: 2,
        slot: SLOT,
      });
    } finally {
      selected.close();
    }

    expect(await deliverReview(TEST_CONTEXT, layout, game, SLOT)).toEqual(result);
    const wake = wakeFilePath(layout, "game-coordinator");
    const wakeBefore = wakeSeq(wake);
    writeFileSync(path, JSON.stringify({ ...reference, briefHash: "0".repeat(64) }));
    await expect(deliverReview(TEST_CONTEXT, layout, game, SLOT)).rejects.toThrow(
      "recorded review result reference could not be verified",
    );
    expect(wakeSeq(wake)).toBe(wakeBefore);
  });

  it.each([false, true])(
    "resumes an unattempted role without replaying completed or unconfirmed wakes (pruned: %s)",
    async (pruned) => {
      const { layout } = await storeModeFixture();
      const game = gameLayout(layout, GAME);
      const codex = fakeCodex(ART);
      const ports = { connect: () => Promise.resolve(codex.client) };
      await send(layout, 1);
      await storeSend(
        { clock: TEST_CLOCK, env: SENDER, layout, ports },
        {},
        { body: "Art review task.", id: uuid(901), to: ART_ROLE },
      );

      const options = { ...TEST_CONTEXT, wakePorts: ports };
      const append = Store.prototype.append;
      const interrupted = vi.spyOn(Store.prototype, "append").mockImplementation(function (
        this: Store,
        input,
      ) {
        if (input.kind === "wake.completed" && input.payload.role === ART_ROLE) {
          throw new Error("Interrupted after the native wake.");
        }
        return append.call(this, input);
      });
      try {
        await expect(deliverReview(options, layout, game, SLOT)).rejects.toThrow(
          "Interrupted after the native wake.",
        );
      } finally {
        interrupted.mockRestore();
      }
      const wakes = () => [
        wakeSeq(wakeFilePath(layout, "game-coordinator")),
        codex.adds().length,
        wakeSeq(wakeFilePath(layout, TECH_ROLE)),
      ];
      expect(existsSync(deliverRecord(layout, game, SLOT))).toBe(false);
      const recorded = showBrief(TEST_CONTEXT, layout, { game: GAME, slot: SLOT });
      expect(recorded.wakePlan?.map(({ role }) => role)).toEqual([ART_ROLE, TECH_ROLE]);
      expect(wakes()).toEqual(["absent", 2, 1]);

      if (pruned) {
        const { path, receipt } = fileAuthority(
          systemGit(TEST_CONTEXT.env),
          layout,
          legacyStorePath(layout),
        )!;
        const { revision } = readRegistry(layout);
        const qualify = (source: Parameters<typeof qualifyGenerationReset>[2]) =>
          qualifyGenerationReset(receipt.head, revision, source);
        const custody = "a".repeat(64);
        const plan = planFileHistoryPrune(path, qualify, custody);
        applyFileHistoryPrune(path, qualify, {
          approval: "test-prune",
          checkBudget: () => {},
          custody,
          planDigest: plan.digest,
        });
      }

      expect(await deliverReview(options, layout, game, SLOT)).toEqual(recorded.result);
      expect(wakes()).toEqual(["absent", 2, 2]);
      expect(briefs(layout)).toEqual([]);
      expect(JSON.parse(readFileSync(deliverRecord(layout, game, SLOT), "utf8"))).toMatchObject({
        briefHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        schema: 2,
      });
      expect(await deliverReview(options, layout, game, SLOT)).toEqual(recorded.result);
      expect(wakes()).toEqual(["absent", 2, 2]);
    },
  );

  it("does not infer unattempted wakes from a legacy brief without a plan", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const messageId = derivedId("review-brief", GAME, SLOT);
    const result = { detail: "Legacy brief.", reason: null, status: "delivered" };
    const recipient = "game-coordinator";
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      storeNotice(store, {
        body: result.detail,
        fallback: result.detail,
        id: messageId,
        to: recipient,
      });
      store.append({
        actor: DELIVERY_KIT_ACTOR,
        key: `review.brief:${GAME}:${SLOT}`,
        kind: "review.brief",
        payload: { exceptions: [], game: GAME, messageId, open: [], recipient, result, slot: SLOT },
      });
    } finally {
      store.close();
    }

    expect(await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT)).toEqual(result);
    await deliverReview(TEST_CONTEXT, layout, game, NEXT);
    expect(wakeSeq(wakeFilePath(layout, recipient))).toBe("absent");
    expect(briefs(layout)).toHaveLength(1);
    expect(brief(layout, SLOT)).toBe(result.detail);
  });

  it("records exact user policy hold evidence in the stored review", async () => {
    const { layout } = await storeModeFixture();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    setPolicyHold(
      store,
      { layout, registry: readRegistry(layout) },
      { ...ACTOR, nativeId: COORDINATOR },
      {
        approval: "request-1",
        id: "policy-tech",
        reason: "User paused Tech.",
        scope: `role:${TECH_ROLE}`,
      },
    );
    store.close();
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, gameLayout(layout, GAME), SLOT);
    expect(showBrief(TEST_CONTEXT, layout, { game: GAME, slot: SLOT })).toMatchObject({
      counts: { policyHolds: 1 },
      policyHolds: [
        { id: "policy-tech", policy: { approval: "request-1", target: { role: TECH_ROLE } } },
      ],
    });
    expect(brief(layout, SLOT)).toContain("Active user policy holds: 1");
  });

  it("sends one wake per recipient with unread originals through each harness adapter", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const codex = fakeCodex(ART);
    const ports = { connect: () => Promise.resolve(codex.client) };
    await send(layout, 2);
    for (const n of [1, 2]) {
      // eslint-disable-next-line no-await-in-loop
      await storeSend(
        { clock: TEST_CLOCK, env: n === 1 ? {} : SENDER, layout, ports },
        {},
        { body: `Art ${n}.`, id: uuid(800 + n), to: ART_ROLE },
      );
    }
    await storeSend(
      { clock: TEST_CLOCK, env: SENDER, layout },
      {},
      { body: "Held.", id: uuid(900), to: `${GAME}/gameplay` },
    );
    const seq = (role: string) => wakeSeq(wakeFilePath(layout, role));
    expect([seq(TECH_ROLE), codex.adds().length]).toEqual([1, 1]);
    await deliverReview({ ...TEST_CONTEXT, env: {}, wakePorts: ports }, layout, game, SLOT);
    expect([seq(TECH_ROLE), codex.adds().length, seq("game-coordinator")]).toEqual([
      2,
      2,
      "absent",
    ]);
    expect(seq(`${GAME}/gameplay`)).toBe("absent");
    await deliverReview({ ...TEST_CONTEXT, env: {}, wakePorts: ports }, layout, game, NEXT);
    expect([seq(TECH_ROLE), codex.adds().length, seq("game-coordinator")]).toEqual([
      3,
      3,
      "absent",
    ]);
    expect(seq(`${GAME}/gameplay`)).toBe("absent");
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(messageStatus(store, uuid(801), true)).toMatchObject({
        body: "Art 1.",
        from: "[unbound]",
        to: ART_ROLE,
      });
    } finally {
      store.close();
    }
  });

  it("keeps peer wakes guarded until both the role hold and question clear", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const owner = { nativeId: TECH, role: TECH_ROLE };
    const store = Store.forLayout(TEST_CONTEXT, layout);
    openQuestion(store, owner, { id: "q-forgotten", title: "Still open?" });
    setHold(store, owner, { id: "h-paused", reason: "Paused.", scope: "role" });
    store.close();
    await send(layout, 1);
    const wake = () => wakeSeq(wakeFilePath(layout, TECH_ROLE));
    expect(wake()).toBe("absent");
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT);
    expect(wake()).toBe("absent");
    const again = Store.forLayout(TEST_CONTEXT, layout);
    releaseHold(again, owner, "h-paused");
    again.close();
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, NEXT);
    expect(wake()).toBe("absent");
    const answering = Store.forLayout(TEST_CONTEXT, layout);
    recordQuestionAnswer(TEST_HOST, answering, owner, "q-forgotten", { text: "Proceed." });
    answering.close();
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, LATER);
    expect(wake()).toBe(1);
  });

  it("reports guarded peer originals until the next eligible review", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const owner = { nativeId: TECH, role: TECH_ROLE };
    const store = Store.forLayout(TEST_CONTEXT, layout);
    openQuestion(store, owner, { id: "q-starved", title: "Which route?" });
    store.close();
    await send(layout, 1);
    const starved = {
      id: uuid(1),
      kind: "wake-question-guarded",
      question: "q-starved",
      role: TECH_ROLE,
      sentAt: new Date(Date.parse(TEST_NOW) + 1000).toISOString(),
    };
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT);
    const first = showBrief(TEST_CONTEXT, layout, { game: GAME, slot: SLOT });
    expect(first.counts.wakes).toMatchObject({ guarded: 1, outstanding: 0, questionGuarded: 1 });
    expect(first.exceptions).toContainEqual(expect.objectContaining(starved));
    expect(first.exceptions.map(({ kind }) => kind)).not.toContain("wake-guarded");
    expect(wakeSeq(wakeFilePath(layout, TECH_ROLE))).toBe("absent");
    const guarded = await storeSend(
      { clock: TEST_CLOCK, env: SENDER, layout },
      {},
      { body: "Task 2.", id: uuid(2), to: TECH_ROLE },
    );
    expect(guarded).toMatchObject({ wake: { status: "guarded" } });
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, NEXT);
    const next = showBrief(TEST_CONTEXT, layout, { game: GAME, slot: NEXT });
    expect(next.counts.wakes).toMatchObject({ guarded: 1, questionGuarded: 1 });
    expect(next.exceptions).toContainEqual(expect.objectContaining(starved));
    expect(next.body).toContain("guarded (1 by the role's own pending question)");
    expect(next.body).toContain(
      `- wake-question-guarded ${TECH_ROLE}: starvation, pending question q-starved withheld ` +
        `send-time wakes; 2 unread, oldest guarded ${uuid(1)}, age `,
    );
    const answering = Store.forLayout(TEST_CONTEXT, layout);
    recordQuestionAnswer(TEST_HOST, answering, owner, "q-starved", { text: "The north route." });
    answering.close();
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, LATER);
    const later = showBrief(TEST_CONTEXT, layout, { game: GAME, slot: LATER });
    expect(later.counts.wakes).toMatchObject({ guarded: 0, questionGuarded: 0 });
    expect(later.exceptions.map(({ kind }) => kind)).not.toContain("wake-question-guarded");
    expect(later.decisions.answers).toEqual([
      { at: TEST_NOW, id: "q-starved", role: TECH_ROLE, work: null },
    ]);
    expect(later.decisions.pending).toEqual([]);
    expect(later.body).not.toContain("The north route.");
    expect(wakeSeq(wakeFilePath(layout, TECH_ROLE))).toBe(1);
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, LATER);
    expect(wakeSeq(wakeFilePath(layout, TECH_ROLE))).toBe(1);
  });

  it("retries an input-guarded coordinator original once at the eligible review", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const role = "game-coordinator";
    const conversation = uuid(600);
    updateRegistry(TEST_CLOCK, layout, 1, (registry) => {
      registry.roles[role]!.harness = "codex";
      registry.roles[role]!.conversations.codex = conversation;
    });
    const codex = fakeCodex(conversation);
    let available = false;
    const client = {
      ...codex.client,
      call: (method: string, params?: unknown) =>
        method === "thread/read" && !available
          ? Promise.resolve({ thread: { canAcceptDirectInput: false, id: conversation } })
          : codex.client.call(method, params),
    };
    const connect = () => Promise.resolve(client);
    const id = uuid(601);
    const sent = await storeSend(
      { clock: TEST_CLOCK, env: { CLAUDE_CODE_SESSION_ID: TECH }, layout, ports: { connect } },
      {},
      { body: "Please review the shipping handoff.", id, to: role },
    );
    expect(sent).toMatchObject({
      message: { id, state: "sent" },
      wake: { evidence: { reason: "input-unavailable" }, status: "guarded" },
    });
    const context = { ...TEST_CONTEXT, env: {}, wakePorts: { connect } };
    await deliverReview(context, layout, game, SLOT);
    expect(codex.adds()).toHaveLength(0);
    available = true;
    await deliverReview(context, layout, game, NEXT);
    await deliverReview(context, layout, game, NEXT);
    expect(codex.adds()).toHaveLength(1);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(messageStatus(store, id)).toMatchObject({ id, state: "sent" });
      const owner = { nativeId: conversation, role };
      expect(readInbox(store, owner).messages).toContainEqual(
        expect.objectContaining({ id, state: "delivered" }),
      );
      retainMessage(store, owner, id, {
        nextBoundary: "Shipping review",
        owner: role,
        reason: "Review pending.",
      });
      expect(messageStatus(store, id)).toMatchObject({ id, state: "retained" });
    } finally {
      store.close();
    }
  });

  it("stores one bounded brief per slot with the new stall count and exact details", async () => {
    const { base, layout, root } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    await send(layout, 1);
    // Seed the remaining originals together; this case verifies review output, not send retries.
    let second = 1;
    const seeded = Store.forLayout(
      { ...TEST_CONTEXT, clock: () => new Date(Date.parse(TEST_NOW) + second * 1000) },
      layout,
    );
    try {
      seeded.transaction(() => {
        for (second = 2; second <= 100; second++) {
          sendMessage(
            seeded,
            { nativeId: COORDINATOR, role: "game-coordinator" },
            { body: `Task ${second}.`, id: uuid(second), intent: "queue", to: TECH_ROLE },
          );
        }
      });
    } finally {
      seeded.close();
    }
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT);
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, NEXT);
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, LATER);
    const stored = [SLOT, NEXT, LATER].map((slot) =>
      showBrief(TEST_CONTEXT, layout, { game: GAME, slot }),
    );
    expect(stored.map(({ messageId }) => messageId)).toEqual(
      [SLOT, NEXT, LATER].map((slot) => derivedId("review-brief", GAME, slot)),
    );
    expect(briefs(layout)).toEqual([]);
    const next = stored[1]!;
    expect(next.body.split("\n").length).toBeLessThanOrEqual(BRIEF_MAX_LINES);
    expect(Buffer.byteLength(next.body, "utf8")).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    expect(next.body).toContain("Exceptions: 102");
    // The 100 stalled originals share one line; review show keeps every exact ID.
    expect(next.body).toMatch(
      new RegExp(
        `- stalled ${TECH_ROLE}: 100 open across two slots \\(100 newly stalled\\), ` +
          `oldest ${uuid(1)}, age \\d+[mhd]\n`,
      ),
    );
    expect(next.body).not.toContain(uuid(50));
    expect(next.body).not.toContain(" more: ");
    expect(next.body).toContain("100 newly stalled");
    expect(brief(layout, LATER)).not.toContain("New review exceptions:");

    let out = "";
    const io = { cwd: base, env: {}, err: () => {}, out: (text: string) => (out += text) };
    expect(
      await main(io, [
        "--root",
        root,
        "review",
        "show",
        "--app",
        GAME,
        "--slot",
        "2026-11-18T16:30:00Z",
      ]),
    ).toBe(EXIT_OK);
    const shown = JSON.parse(out) as Record<string, unknown>;
    expect(shown).toMatchObject({
      appId: GAME,
      kind: "review-show",
      messageId: derivedId("review-brief", GAME, NEXT),
      recipient: "game-coordinator",
      slot: "2026-11-18T16:30:00.000Z",
      decisions: { pending: [], recorded: [] },
      native: {
        questions: expect.arrayContaining([
          expect.objectContaining({ role: ART_ROLE, visibility: "unknown" }),
          expect.objectContaining({ role: "game-coordinator", visibility: "unknown" }),
        ]),
      },
    });
    expect(shown.exceptions).toHaveLength(102);
    expect(shown.exceptions).toContainEqual(
      expect.objectContaining({ id: uuid(50), kind: "stalled", role: TECH_ROLE }),
    );
    expect(shown.body).toBe(next.body);
    out = "";
    expect(await main(io, ["--root", root, "review", "show"])).toBe(EXIT_OK);
    expect(JSON.parse(out)).toMatchObject({ slot: "2026-11-18T17:30:00.000Z" });
  });

  it("records the exact unread original before the review wakes again", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const codex = fakeCodex(ART, () => {
      throw new Error("Connection dropped.");
    });
    const ports = { connect: () => Promise.resolve(codex.client) };
    const id = uuid(901);
    const sent = await storeSend(
      { clock: TEST_CLOCK, env: SENDER, layout, ports },
      {},
      { body: "Uncertain wake.", id, to: ART_ROLE },
    );
    expect(sent.wake.evidence.outcome).toBe("ambiguous");
    await deliverReview({ ...TEST_CONTEXT, env: {}, wakePorts: ports }, layout, game, SLOT);
    expect(showBrief(TEST_CONTEXT, layout, { game: GAME, slot: SLOT })).toMatchObject({
      unread: [{ id, to: ART_ROLE, wake: sent.wake.evidence }],
    });
    // The queue shows no earlier wake, so the review's one wake is not a duplicate.
    expect(codex.adds()).toHaveLength(2);
  });

  it("reports a retained original once its declared boundary is due across two slots", async () => {
    const { base, layout, root } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    await send(layout, 5);
    const held = Store.forLayout(
      { ...TEST_CONTEXT, clock: clockAt("2026-11-18T15:00:00.000Z") },
      layout,
    );
    const actor = { nativeId: TECH, role: TECH_ROLE };
    const owner = ART_ROLE;
    const reason = "Waiting for the checked capture";
    const nextBoundary = "Next scheduled review, 2026-11-18T11:30:00-05:00";
    try {
      retainMessage(held, actor, uuid(1), { nextBoundary, owner, reason });
      retainMessage(held, actor, uuid(2), {
        nextBoundary: "Until the user clears the hold",
        owner,
        reason,
      });
      retainMessage(held, actor, uuid(3), {
        nextBoundary: "2026-11-18T18:30:00Z",
        owner,
        reason,
      });
      retainMessage(held, actor, uuid(4), { nextBoundary: "Next scheduled review", owner, reason });
      retainMessage(held, actor, uuid(5), {
        nextBoundary: "2026-09-31T16:30:00Z",
        owner,
        reason,
      });
    } finally {
      held.close();
    }
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT);
    expect(brief(layout, SLOT)).not.toContain("retention-overdue");
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, NEXT);
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, LATER);

    let out = "";
    const io = { cwd: base, env: {}, err: () => {}, out: (text: string) => (out += text) };
    expect(
      await main(io, [
        "--root",
        root,
        "review",
        "show",
        "--app",
        GAME,
        "--slot",
        "2026-11-18T16:30:00Z",
      ]),
    ).toBe(EXIT_OK);
    const shown = JSON.parse(out) as { exceptions: { kind: string }[] };
    expect(shown.exceptions.filter((exception) => exception.kind === "retention-overdue")).toEqual([
      {
        id: uuid(1),
        kind: "retention-overdue",
        retention: { at: "2026-11-18T15:00:00.000Z", nextBoundary, owner, reason },
        role: TECH_ROLE,
        sentAt: expect.any(String),
        state: "retained",
      },
      expect.objectContaining({ id: uuid(4) }),
    ]);
    const due = brief(layout, NEXT);
    expect(due).toContain(`- retention-overdue ${TECH_ROLE}: 2 due, oldest ${uuid(1)}, age `);
    expect(due).toContain("recipient reconciles each original with its owner");
    expect(due).toContain("2 newly overdue retained");
    const later = brief(layout, LATER);
    expect(later).toContain(`- retention-overdue ${TECH_ROLE}: 2 due, oldest ${uuid(1)}`);
    expect(later).not.toContain("New review exceptions:");
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.index.rows("review_briefs")).toHaveLength(3);
      expect(messageStatus(store, uuid(1))).toMatchObject({
        retention: { nextBoundary, owner, reason },
        state: "retained",
      });
      const packets = store
        .events({ kinds: ["msg.sent"] })
        .filter(({ payload }) =>
          JSON.stringify(payload.links).includes("review-retention-overdue"),
        );
      expect(packets).toHaveLength(1);
      expect(packets[0]?.payload).toMatchObject({
        links: expect.arrayContaining([
          { kind: "message", ref: uuid(1) },
          { kind: "message", ref: uuid(4) },
        ]),
        to: ART_ROLE,
      });
    } finally {
      store.close();
    }
  });

  it("keeps overdue routing after the closed packet and its wakes are absent from the restored view", async () => {
    const { layout } = await storeModeFixture();
    const { layout: restored } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const restoredGame = gameLayout(restored, GAME);
    const recipient = { nativeId: TECH, role: TECH_ROLE };
    const owner = { nativeId: ART, role: ART_ROLE };
    const original = uuid(1);
    const retention = {
      nextBoundary: "Next scheduled review",
      owner: owner.role,
      reason: "Waiting for capture",
    };
    await send(layout, 1);
    const context = { ...TEST_CONTEXT, clock: clockAt("2026-11-18T15:00:00.000Z") };
    const first = Store.forLayout(context, layout);
    try {
      retainMessage(first, recipient, original, retention);
    } finally {
      first.close();
    }
    await deliverReview(TEST_CONTEXT, layout, game, SLOT);
    await deliverReview(TEST_CONTEXT, layout, game, NEXT);
    const before = Store.forLayout(context, layout);
    const after = Store.forLayout(context, restored);
    try {
      const packet = before
        .events({ kinds: ["msg.sent"] })
        .find(
          ({ payload }) =>
            payload.to === owner.role &&
            JSON.stringify(payload.links).includes("review-retention-overdue"),
        );
      expect(packet).toBeDefined();
      const packetId = packet!.payload.id as string;
      closeMessage(before, owner, packetId);
      expect(messageStatus(before, packetId).state).toBe("handled");
      expect(before.index.get("review_retention_routes", [original])?.owner).toBe(owner.role);
      const kept = before
        .events()
        .filter(
          ({ kind, payload }) =>
            kind === "review.brief" ||
            ((kind === "msg.sent" || kind === "msg.retained" || kind === "msg.collected") &&
              payload.id === original) ||
            (kind === "inbox.read" &&
              Array.isArray(payload.delivered) &&
              payload.delivered.includes(original)),
        );
      for (const { actor, at, key, kind, payload } of kept) {
        after.append({ actor, at, key, kind, payload });
      }
      expect(after.index.get("messages", [packetId])).toBeUndefined();
      expect(after.index.rows("wakes")).toHaveLength(0);
    } finally {
      before.close();
      after.close();
    }
    await deliverReview(TEST_CONTEXT, restored, restoredGame, LATER);
    const reread = Store.forLayout(
      { ...TEST_CONTEXT, clock: clockAt("2026-11-18T17:45:00.000Z") },
      restored,
    );
    try {
      expect(messageStatus(reread, original).state).toBe("retained");
      const review = reread.event(`review.brief:${GAME}:${LATER}`)!;
      expect(review.payload.exceptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: original, kind: "retention-overdue" }),
        ]),
      );
      expect(review.payload.wakePlan).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ role: owner.role })]),
      );
      expect(reread.index.rows("messages").some((row) => row.to_role === owner.role)).toBe(false);
      retainMessage(reread, recipient, original, {
        ...retention,
        reason: "Waiting for verified build",
      });
    } finally {
      reread.close();
    }
    await deliverReview(TEST_CONTEXT, restored, restoredGame, LATER + 3600);
    await deliverReview(TEST_CONTEXT, restored, restoredGame, LATER + 7200);
    expect(briefs(restored).filter((packet) => packet.to_role === owner.role)).toHaveLength(1);
  });

  it("reports a newly stalled ID while an earlier original remains stalled", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    await send(layout, 1);
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, SLOT);
    await send(layout, 2);
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, NEXT);
    await deliverReview({ ...TEST_CONTEXT, env: {} }, layout, game, LATER);

    const last = brief(layout, LATER);
    expect(last).toContain(
      `- stalled ${TECH_ROLE}: 2 open across two slots (1 newly stalled), oldest ${uuid(1)}, age `,
    );
    expect(last).not.toContain(uuid(2));
    expect(brief(layout, NEXT)).toContain("1 newly stalled");
    expect(last).toContain("1 newly stalled");
    expect(briefs(layout)).toEqual([]);
  });

  it("skips a game that does not host the route without storing anything", async () => {
    const { layout } = await storeModeFixture();
    const other = gameLayout(layout, "chibis-way-home");
    const result = await deliverReview(TEST_CONTEXT, layout, other, SLOT);
    expect(result).toMatchObject({ reason: "nothing-due", status: "skipped" });
    expect(JSON.parse(readFileSync(deliverRecord(layout, other, SLOT), "utf8"))).toMatchObject({
      ...result,
      schema: 1,
    });
    expect(await deliverReview(TEST_CONTEXT, layout, other, SLOT)).toEqual(result);
    expect(briefs(layout)).toEqual([]);
  });
});

describe("coordination events", () => {
  it("go to the store as messages, never to the event outbox", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    coordinationEmit(
      TEST_CONTEXT,
      layout,
      game,
      "Archie",
    )("review-stuck", "k-1", "needs reconciliation");
    expect(existsSync(join(game.busDir, "events"))).toBe(false);
    expect(briefs(layout)).toEqual([
      expect.objectContaining({
        body: "Archie bus: needs reconciliation",
        id: derivedId("coordination-event", GAME, "review-stuck", "k-1"),
        to_role: "game-coordinator",
      }),
    ]);
  });
});

/** What the legacy collectors return for one Codex role with a pending question and a failed child. */
function collectedFor(
  request: CollectRequest,
  workerStatus: "complete" | "partial" = "complete",
  attempted?: string,
): Collected {
  const question = {
    item_id: "item-9",
    kind: "question_tool",
    options: ["Yes", "No"],
    proof_complete: true,
    proof_refs: [
      {
        kind: "owner_pending_attestation",
        question_index: 0,
        question_item_id: "item-9",
        question_turn_id: "turn-9",
        recipient: ART,
      },
    ],
    proof_scope: "latest_turn",
    question_index: 0,
    state: "pending",
    title: "Ship the new map?",
    turn_id: "turn-9",
  };
  const child = {
    child_id: attempted ?? uuid(1001),
    complete: true,
    error_code: "tool_failed",
    lineage_verified: true,
    parent_id: ART,
    provenance: "native_protocol",
    requires_parent_action: true,
    status: "complete",
    turn_id: uuid(1002),
    turn_status: "failed",
  };
  expect(request).toMatchObject({ parents: [ART], recipients: [ART] });
  return {
    collection_budget: { calls_used: 4, max_calls: 256, reason_code: null },
    history: {},
    question_state: { [ART]: { complete: true, questions: [question], status: "complete" } },
    worker_health: {
      [ART]: {
        children: [child],
        complete: workerStatus === "complete",
        diagnostics: workerStatus === "partial" ? ["native_timeout"] : [],
        ...(attempted === undefined ? {} : { next_child_after: attempted }),
        provenance: "native_protocol",
        schema_status: "available",
        status: workerStatus,
      },
    },
  };
}

function brief(layout: Layout, slot: number): string {
  return showBrief(TEST_CONTEXT, layout, { game: GAME, slot }).body;
}

describe("native checks in the stored brief", () => {
  it("seeds a legacy cursor, advances on a new attempt and survives a stalled slot", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const attempted = uuid(1003);
    const collect = vi.fn((request: CollectRequest) => {
      if (request.slot === SLOT) {
        return Promise.resolve(collectedFor(request));
      }
      if (request.slot === NEXT) {
        return Promise.resolve(collectedFor(request, "complete", attempted));
      }
      return Promise.resolve({
        collection_budget: {},
        history: {},
        question_state: {},
        worker_health: {},
      });
    });
    const options = { ...TEST_CONTEXT, collect, env: {} };
    const workerAt = (slot: number) =>
      showBrief(TEST_CONTEXT, layout, { slot }).native.workers.find(
        ({ role }) => role === ART_ROLE,
      );

    await deliverReview(options, layout, game, SLOT);
    expect(workerAt(SLOT)?.cursor).toBeUndefined();
    await deliverReview(options, layout, game, NEXT);
    expect(collect.mock.calls[1]?.[0].workerCursors).toEqual({ [ART]: uuid(1001) });
    expect(workerAt(NEXT)?.cursor).toEqual({ afterChildId: attempted, parentNativeId: ART });
    await deliverReview(options, layout, game, NEXT);
    expect(collect).toHaveBeenCalledTimes(2);
    await deliverReview(options, layout, game, LATER);
    expect(collect.mock.calls[2]?.[0].workerCursors).toEqual({ [ART]: attempted });
    expect(workerAt(LATER)).toMatchObject({
      coverage: "unavailable",
      cursor: { afterChildId: attempted, parentNativeId: ART },
      failures: [],
      lineage: null,
    });

    const replacement = uuid(1010);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.roles[ART_ROLE]!.conversations.codex = replacement;
    });
    const reboundSlot = LATER + 3600;
    await deliverReview(options, layout, game, reboundSlot);
    expect(collect.mock.calls[3]?.[0]).toMatchObject({ parents: [replacement] });
    expect(collect.mock.calls[3]?.[0].workerCursors).toBeUndefined();
    expect(workerAt(reboundSlot)?.cursor).toBeUndefined();
  });

  it("keeps previous worker evidence separate and discards progress on a binding change", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const observed = {
      childId: uuid(1001),
      observedAt: TEST_NOW,
      threadStatus: "idle",
      updatedAt: 20,
    };
    const progress = { observations: [observed], parentNativeId: ART, schema: 1 };
    const collect = vi.fn((request: CollectRequest): Promise<Collected> => {
      if (request.slot === SLOT) {
        const result = collectedFor(request, "partial");
        return Promise.resolve({
          ...result,
          worker_health: {
            [ART]: {
              ...(result.worker_health[ART] as object),
              counts: { discovered: 2, observed: 1, omitted: 1 },
              inventories: {
                active: { pages: 1, status: "complete" },
                archived: { diagnostics: ["prior_inventory_only"], pages: 0, status: "partial" },
              },
              previously_listed: [uuid(1100)],
              progress,
              unvisited_child_ids: [uuid(1100)],
            },
          },
        });
      }
      return Promise.resolve({
        collection_budget: {},
        history: {},
        question_state: {},
        worker_health: {},
      });
    });
    const options = { ...TEST_CONTEXT, collect, env: {} };
    await deliverReview(options, layout, game, SLOT);
    expect(showBrief(TEST_CONTEXT, layout, { slot: SLOT }).native.workers).toContainEqual(
      expect.objectContaining({
        inventory: {
          active: { pages: 1, reason: null, status: "complete" },
          archived: { pages: 0, reason: "prior_inventory_only", status: "partial" },
          discovered: 2,
          observed: 1,
          omitted: 1,
          previouslyListedChildIds: [uuid(1100)],
          unvisitedChildIds: [uuid(1100)],
        },
        role: ART_ROLE,
      }),
    );
    await deliverReview(options, layout, game, NEXT);
    expect(collect.mock.calls[1]?.[0].workerProgress).toEqual({ [ART]: progress });
    expect(showBrief(TEST_CONTEXT, layout, { slot: NEXT }).native.workers).toContainEqual(
      expect.objectContaining({
        coverage: "unavailable",
        failures: [],
        lineage: null,
        previouslyVerified: [observed],
        progress,
        role: ART_ROLE,
      }),
    );
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.roles[ART_ROLE]!.conversations.codex = uuid(1010);
    });
    await deliverReview(options, layout, game, LATER);
    expect(collect.mock.calls[2]?.[0].workerProgress).toBeUndefined();
  });

  it("reports a pending Codex question every slot and a failed worker once", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const collect = vi.fn((request: CollectRequest) => Promise.resolve(collectedFor(request)));
    const options = { collect, env: {} };
    await deliverReview({ ...TEST_CONTEXT, ...options }, layout, game, SLOT);
    const first = brief(layout, SLOT);
    expect(first).toContain(
      "Native prompt visibility: 4 unknown; history: 1 complete, 1 with pending attestations",
    );
    expect(first).toContain("Worker parents: 1 complete, 0 partial, 3 unknown, 1 failed children");
    expect(first).toContain(
      "- question-pending archies-dog-walks/art: owner-attested turn turn-9 item item-9",
    );
    const stored = JSON.stringify(showBrief(TEST_CONTEXT, layout, { slot: SLOT }));
    expect(stored).not.toContain("Ship the new map?");
    expect(first).toContain(
      `- worker-failed archies-dog-walks/art: child ${uuid(1001)} turn ${uuid(1002)} failed (tool_failed)`,
    );
    await deliverReview({ ...TEST_CONTEXT, ...options }, layout, game, NEXT);
    const second = brief(layout, NEXT);
    expect(second).toContain("- question-pending archies-dog-walks/art");
    expect(second).not.toContain("- worker-failed");
    expect(second).toContain("1 failed children (0 newly reported)");
    // A repeated slot is answered from the store without another native read.
    await deliverReview({ ...TEST_CONTEXT, ...options }, layout, game, NEXT);
    expect(collect).toHaveBeenCalledTimes(2);
  });

  it("reports retained verified reads as partial and preserves the incomplete count", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const collect = (request: CollectRequest) => Promise.resolve(collectedFor(request, "partial"));
    await deliverReview({ ...TEST_CONTEXT, collect, env: {} }, layout, game, SLOT);
    const body = brief(layout, SLOT);
    expect(body).toContain("Worker parents: 0 complete, 1 partial, 3 unknown, 1 failed children");
    expect(body).toContain(
      "- worker-unknown archies-dog-walks/art: verified partial coverage (native_timeout)",
    );
    const row = showBrief(TEST_CONTEXT, layout, { slot: SLOT });
    expect(row.counts.native).toMatchObject({
      workers: { failed: 1, ok: 0, partial: 1, unknown: 4 },
    });
    expect(row.native.workers).toContainEqual(
      expect.objectContaining({
        coverage: "partial",
        failures: [[uuid(1001), uuid(1002), "tool_failed"]],
        role: ART_ROLE,
        status: "unknown",
      }),
    );
  });

  it("reports unknown only when the native check is unavailable", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const connect = () => Promise.reject(new Error("no control socket"));
    await deliverReview({ ...TEST_CONTEXT, env: {}, wakePorts: { connect } }, layout, game, SLOT);
    const body = brief(layout, SLOT);
    expect(body).toContain("Native prompt visibility: 4 unknown; history: 0 complete");
    expect(body).toContain("- question-unknown archies-dog-walks/art: control_unavailable");
    expect(body).toContain("- worker-unknown archies-dog-walks/art: control_unavailable");
    expect(showBrief(TEST_CONTEXT, layout, { slot: SLOT }).native.workers).toContainEqual(
      expect.objectContaining({ coverage: "unavailable", role: ART_ROLE, status: "unknown" }),
    );
  });

  it("keeps current visibility unknown when the native question history is complete", async () => {
    const { layout } = await storeModeFixture([TECH_ROLE, ART_ROLE]);
    const game = gameLayout(layout, GAME);
    const codex = fakeCodex(ART);
    await deliverReview(
      { ...TEST_CONTEXT, env: {}, wakePorts: { connect: () => Promise.resolve(codex.client) } },
      layout,
      game,
      SLOT,
    );
    expect(codex.calls.map((call) => call.method)).toContain("thread/items/list");
    expect(codex.adds()).toEqual([]);
    const body = brief(layout, SLOT);
    expect(body).toContain("Native prompt visibility: 4 unknown; history: 1 complete");
    expect(body).toContain("Exact native prompt inspection unavailable for 1 role.");
    expect(body).not.toContain("- question-unknown archies-dog-walks/art");
    const row = showBrief(TEST_CONTEXT, layout, { slot: SLOT });
    expect(row.native.questions).toContainEqual(
      expect.objectContaining({
        role: ART_ROLE,
        visibility: "unknown",
        visibilityReason: "exact_unresolved_request_unavailable",
      }),
    );
  });
});

describe("channel status in the stored brief", () => {
  const STALE = "e1e1e1e1-0000-4000-8000-000000000000";
  const channelExceptions = (layout: Layout, slot: number) =>
    brief(layout, slot)
      .split("\n")
      .filter((line) => line.startsWith("- channel-"));
  const collect = () =>
    Promise.resolve({ collection_budget: {}, history: {}, question_state: {}, worker_health: {} });

  it("reports each active Claude role whose channel is missing or on another conversation", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    rmSync(join(stateRoot(layout), "channel", "roles", `${TECH_ROLE}.json`));
    await deliverReview({ ...TEST_CONTEXT, collect, env: {} }, layout, game, SLOT);
    // The held gameplay role and the Codex art role are not reported.
    expect(channelExceptions(layout, SLOT)).toEqual([
      `- channel-unresolved ${TECH_ROLE}: no channel status`,
    ]);
    channelStatus(layout, TECH_ROLE, STALE);
    await deliverReview({ ...TEST_CONTEXT, collect, env: {} }, layout, game, NEXT);
    expect(channelExceptions(layout, NEXT)).toEqual([
      `- channel-unresolved ${TECH_ROLE}: channel on e1e1e1e1`,
    ]);
    expect(showBrief(TEST_CONTEXT, layout, { slot: NEXT }).native.channels).toEqual([
      expect.objectContaining({
        binding: TECH,
        conversation: STALE,
        pid: 4242,
        role: TECH_ROLE,
        status: "stale",
      }),
      expect.objectContaining({
        binding: COORDINATOR,
        conversation: COORDINATOR,
        role: "game-coordinator",
        status: "current",
      }),
    ]);
    channelStatus(layout, TECH_ROLE, TECH);
    await deliverReview({ ...TEST_CONTEXT, collect, env: {} }, layout, game, LATER);
    expect(channelExceptions(layout, LATER)).toEqual([]);
    expect(showBrief(TEST_CONTEXT, layout, { slot: LATER }).counts.native).toMatchObject({
      channels: { current: 2, missing: 0, stale: 0, unreadable: 0 },
    });
  });

  it("reports unknown when the channel status cannot be read", async () => {
    const { layout } = await storeModeFixture();
    const game = gameLayout(layout, GAME);
    const roles = join(stateRoot(layout), "channel", "roles");
    rmSync(roles, { recursive: true });
    // A file where the status directory belongs: every read fails with ENOTDIR.
    writeFileSync(roles, "");
    const result = await deliverReview({ ...TEST_CONTEXT, collect, env: {} }, layout, game, SLOT);
    expect(result?.status).toBe("delivered");
    expect(channelExceptions(layout, SLOT)).toEqual([
      "- channel-unknown (2 roles): channel status unreadable",
    ]);
  });
});

describe("brief exceptions", () => {
  const counts = {
    byRole: {},
    completes: 0,
    decisions: { pending: 0, recorded: 0 },
    native: {
      claudeRoles: 3,
      questions: {
        historyComplete: 0,
        pending: 0,
        surveyed: 1,
        unavailableCapability: 0,
        visibilityUnknown: 4,
      },
      workers: { failed: 0, ok: 0, unknown: 0 },
    },
    open: 0,
    policyHolds: 0,
    readyHandoffs: 0,
    runnerEvents: 0,
    states: { delivered: 0, retained: 0, sent: 0 },
    unconfirmed: 0,
    unread: 0,
    wakes: { ambiguous: 0, failed: 0, guarded: 0, outstanding: 0 },
  };
  const game = () => gameLayout(storeFixture().layout, GAME);
  const at = (minutes: number) => new Date((SLOT - minutes * 60) * 1000).toISOString();

  it("groups stalled and overdue originals per recipient with count, oldest ID and age", () => {
    const exceptions: BriefException[] = [
      {
        id: uuid(3),
        kind: "stalled",
        newlyStalled: true,
        role: TECH_ROLE,
        sentAt: at(30),
        state: "sent",
      },
      { id: uuid(4), kind: "stalled", role: ART_ROLE, sentAt: at(3 * 24 * 60), state: "sent" },
      { id: uuid(1), kind: "stalled", role: TECH_ROLE, sentAt: at(5 * 60), state: "delivered" },
      {
        id: uuid(5),
        kind: "retention-overdue",
        role: TECH_ROLE,
        sentAt: at(90),
        state: "retained",
      },
      { detail: "recipient-held", kind: "wake-guarded", role: ART_ROLE },
    ];
    const lines = composeBrief(game(), SLOT, { counts, exceptions }).split("\n");
    expect(lines).toContain("Worker parents: 0 complete, 0 partial, 0 unknown, 0 failed children");
    expect(lines.filter((line) => line.startsWith("- "))).toEqual([
      `- retention-overdue ${TECH_ROLE}: 1 due, oldest ${uuid(5)}, age 90m; ` +
        "recipient reconciles each original with its owner",
      `- stalled ${TECH_ROLE}: 2 open across two slots (1 newly stalled), oldest ${uuid(1)}, age 5h`,
      `- stalled ${ART_ROLE}: 1 open across two slots (0 newly stalled), oldest ${uuid(4)}, age 3d`,
      `- wake-guarded ${ART_ROLE}: recipient-held`,
    ]);
    expect(lines).toContain("Exceptions: 5");
  });

  it("prioritizes new questions and delivery failures without changing stored receipts", async () => {
    const { layout } = await storeModeFixture();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const result = { detail: "Stored.", reason: null, status: "delivered" };
    const pending = { kind: "store-question-pending", role: TECH_ROLE, id: "q-existing" };
    const exceptions = [
      {
        kind: "work-ready",
        role: TECH_ROLE,
        id: "repo:work-1234",
        detail: "no parent work linked",
      },
      pending,
      { kind: "retention-overdue", role: ART_ROLE, id: uuid(7) },
      { kind: "wake-failed", role: TECH_ROLE, detail: "wake failed" },
      { ...pending, id: "q-new" },
    ];
    try {
      for (const slot of [SLOT, NEXT, LATER]) {
        const eventId = uuid(slot === SLOT ? 91 : slot === NEXT ? 92 : 93);
        store.append({
          actor: DELIVERY_KIT_ACTOR,
          key: `bus.event:${eventId}`,
          kind: "bus.event",
          payload: { game: GAME, id: eventId, key: eventId, kind: "deploy", status: "failed" },
        });
        store.append({
          actor: DELIVERY_KIT_ACTOR,
          key: `review.brief:${GAME}:${slot}`,
          kind: "review.brief",
          payload: {
            counts,
            eventDriven: true,
            exceptions: slot === SLOT ? [pending] : exceptions,
            game: GAME,
            messageId: derivedId("review-brief", GAME, slot),
            open: [],
            recipient: "game-coordinator",
            result,
            slot,
          },
        });
      }
    } finally {
      store.close();
    }
    const shown = showBrief(TEST_CONTEXT, layout, { game: GAME, slot: NEXT });
    expect(shown.exceptions).toEqual(exceptions);
    expect(shown.result).toEqual(result);
    expect(shown.body.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      expect.stringContaining("q-new"),
      expect.stringContaining("wake-failed"),
      expect.stringContaining(`delivery-failed ${GAME}: deploy failed (event ${uuid(92)})`),
      expect.stringContaining(`oldest ${uuid(7)}, age unknown`),
      expect.stringContaining("q-existing"),
      expect.stringContaining("work-ready repo:work-1234"),
    ]);
  });

  it("promotes a continuing handoff ahead of ordinary exceptions", () => {
    const ready = { kind: "work-ready" as const, role: ART_ROLE, detail: "no parent work linked" };
    const exceptions: BriefException[] = [
      { ...ready, id: "repo:work-0001" },
      { kind: "unconfirmed", role: ART_ROLE, id: uuid(1) },
      { ...ready, id: "repo:work-0002" },
    ];
    const handoff = { owner: ART_ROLE, parent: null, readyAt: at(60), repository: "repo" };
    const readyHandoffs = [
      { ...handoff, id: "work-0001" },
      { ...handoff, id: "work-0002" },
    ];
    const body = composeBrief(
      game(),
      SLOT,
      { counts, exceptions, readyHandoffs },
      {
        previous: {
          exceptions: [],
          readyHandoffs: [
            { ...handoff, id: "work-0001", readyAt: at(120) },
            { ...handoff, id: "work-0002" },
          ],
        },
      },
    );
    expect(body.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      `- work-ready repo:work-0002 from ${ART_ROLE}: no parent work linked, still ready since previous review`,
      expect.stringContaining("work-ready repo:work-0001"),
      expect.stringContaining("unconfirmed"),
    ]);
    expect(body).toContain("Record handling with msg done or keep an item open with msg retain.");
  });

  it("groups only identical visibility causes and fits actions before a large role inventory", () => {
    const byRole = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`role-${i}`, counts.states]),
    );
    const exceptions: BriefException[] = [
      { kind: "worker-unknown", role: TECH_ROLE, detail: "unavailable" },
      { kind: "question-unknown", role: TECH_ROLE, detail: "unavailable" },
      { kind: "question-unknown", role: ART_ROLE, detail: "unavailable" },
      { kind: "question-unknown", role: "other", detail: "partial" },
      { kind: "question-pending", role: ART_ROLE, detail: "turn 3 item 4", title: "Old title" },
    ];
    const body = composeBrief(
      game(),
      SLOT,
      {
        counts: { ...counts, byRole, open: 6, states: { sent: 1, delivered: 2, retained: 3 } },
        exceptions,
      },
      { titles: false },
    );
    expect(body).toContain("unread 1, delivered awaiting disposition 2, retained 3");
    expect(body).not.toContain("Old title");
    expect(body.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      `- question-pending ${ART_ROLE}: turn 3 item 4`,
      `- worker-unknown ${TECH_ROLE}: unavailable`,
      "- question-unknown (2 roles): unavailable",
      "- question-unknown other: partial",
    ]);
    expect(body).toContain("Detail: coordination-kit review show");
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    expect(body.split("\n").length).toBeLessThanOrEqual(BRIEF_MAX_LINES);
  });

  it("skips an oversized line without hiding the next actionable ID", () => {
    const exceptions: BriefException[] = [
      { kind: "question-pending", role: TECH_ROLE, detail: "é".repeat(BRIEF_MAX_BYTES / 2) },
      { kind: "retention-overdue", role: ART_ROLE, id: uuid(9) },
    ];
    const body = composeBrief(game(), SLOT, { counts, exceptions });
    expect(body).toContain(uuid(9));
    expect(body).toContain("- 1 more: coordination-kit review show");
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
  });

  it("counts every exception a cut-off line stands for", () => {
    const exceptions: BriefException[] = Array.from({ length: 80 }, (_, n) => ({
      detail: "recipient-held",
      kind: "wake-guarded",
      role: `role-${n}`,
    }));
    exceptions.push(
      ...[ART_ROLE, TECH_ROLE].map((role) => ({
        kind: "worker-unknown" as const,
        role,
        detail: "unavailable",
      })),
    );
    const body = composeBrief(game(), SLOT, { counts, exceptions });
    const shown = body.split("\n").filter((line) => line.startsWith("- wake-guarded")).length;
    expect(body).toContain(`- ${82 - shown} more: coordination-kit review show`);
    expect(body.split("\n").length).toBeLessThanOrEqual(BRIEF_MAX_LINES);
  });
});

it("shows ready work under its exact recorded parent without reopening finished or blocked work", async () => {
  const { base, layout, root } = await storeModeFixture();
  const store = Store.forLayout(TEST_CONTEXT, layout);
  const parent = { id: "work-0101", repository: GAME };
  const ready = { id: "work-0102", repository: "art-kit" };
  const unknownParent = { id: "work-0103", repository: "art-kit" };
  const unrecordedParent = { id: "work-0104", repository: GAME };
  const started = { id: "work-0105", repository: "art-kit" };
  const finished = { id: "work-0106", repository: "art-kit" };
  const blocked = { id: "work-0107", repository: "art-kit" };
  const superseded = { id: "work-0108", repository: "art-kit" };
  const cancelled = { id: "work-0109", repository: "art-kit" };
  const owner = "art-kit";
  try {
    startWork(store, ACTOR, { owner: TECH_ROLE, parent: null, ref: parent });
    for (const ref of [ready, finished, blocked, superseded, cancelled]) {
      startWork(store, ACTOR, { owner, parent, ref });
      readyWork(store, ACTOR, { ref });
    }
    startWork(store, ACTOR, { owner, parent: unrecordedParent, ref: unknownParent });
    readyWork(store, ACTOR, { ref: unknownParent });
    startWork(store, ACTOR, { owner, parent: null, ref: started });
    finishWork(store, ACTOR, { owner, ref: finished });
    finishWork(store, ACTOR, {
      owner,
      ref: superseded,
      status: "superseded",
      successors: ["work-0110"],
    });
    finishWork(store, ACTOR, { owner, ref: cancelled, status: "cancelled" });
    blockWork(store, ACTOR, { owner, reason: "Awaiting dependency", ref: blocked });
  } finally {
    store.close();
  }

  await deliverReview(
    {
      ...TEST_CONTEXT,
      collect: () =>
        Promise.resolve({
          collection_budget: {},
          history: {},
          question_state: {},
          worker_health: {},
        }),
      env: {},
    },
    layout,
    gameLayout(layout, GAME),
    SLOT,
  );
  const record = showBrief(TEST_CONTEXT, layout, { slot: SLOT });
  expect(record.counts.readyHandoffs).toBe(2);
  expect(record.readyHandoffs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...ready, owner, parent: { ...parent, owner: TECH_ROLE } }),
      expect.objectContaining({
        ...unknownParent,
        owner,
        parent: { ...unrecordedParent, owner: null },
      }),
    ]),
  );
  expect(record.body).toContain("Ready work handoffs: 2");
  expect(record.body).toContain(
    `- work-ready art-kit:work-0102 from art-kit: parent ${GAME}:work-0101, owner ${TECH_ROLE}`,
  );
  const noticeId = derivedId("review-brief", GAME, SLOT);
  const messages = Store.forLayout(TEST_CONTEXT, layout);
  try {
    expect(messageStatus(messages, noticeId, true)).toMatchObject({
      body: expect.stringContaining("review show"),
      links: expect.arrayContaining([{ kind: "work", ref: "art-kit:work-0103" }]),
      to: "game-coordinator",
    });
    expect(messageStatus(messages, noticeId, true).body).not.toContain("work-0102");
    closeMessage(messages, { ...ACTOR, nativeId: COORDINATOR }, noticeId);
  } finally {
    messages.close();
  }
  const wake = wakeFilePath(layout, "game-coordinator");
  expect(wakeSeq(wake)).toBe(1);
  await deliverReview(TEST_CONTEXT, layout, gameLayout(layout, GAME), NEXT);
  expect(briefs(layout)).toEqual([expect.objectContaining({ id: noticeId })]);
  expect(wakeSeq(wake)).toBe(1);
  let out = "";
  const io = { cwd: base, env: {}, err: () => {}, out: (value: string) => (out += value) };
  expect(await main(io, ["--root", root, "review", "show"])).toBe(EXIT_OK);
  expect(JSON.parse(out)).toMatchObject({ readyHandoffs: record.readyHandoffs });
  expect(record.body).not.toContain("still ready since previous review");
  expect(showBrief(TEST_CONTEXT, layout, { slot: NEXT }).body).toContain(
    `- work-ready art-kit:work-0102 from art-kit: parent ${GAME}:work-0101, owner ${TECH_ROLE}, ` +
      "still ready since previous review",
  );
});
