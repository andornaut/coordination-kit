import fs, { existsSync, readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";

import { expect, it, vi } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_OK, EXIT_REFUSED } from "../../core/cli/io.ts";
import { clockAt, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store, storePath } from "../../store/db.ts";
import {
  listHolds,
  listQuestions,
  openQuestion,
  setHold,
} from "../../store/decisions/questions.ts";
import { sha256 } from "../../store/eventCodec.ts";
import { readFileJournalFence } from "../../store/files/journal.ts";
import {
  closeMessage,
  messageWithBody,
  readInbox,
  sendMessage,
} from "../../store/messages/messages.ts";
import { recordSession } from "../../store/sessions/handoffs.ts";
import { COORDINATOR, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { StoreError } from "../../store/types.ts";

vi.setConfig({ testTimeout: 15_000 });

const COORDINATOR_ACTOR = { nativeId: COORDINATOR, role: "game-coordinator" };
const OWNER = { nativeId: TECH, role: `${GAME}/tech` };
const RETAINED = "00000000-0000-4000-8000-000000000001";
const RETIRED = "00000000-0000-4000-8000-000000000003";
const RETIRED_LATER = "00000000-0000-4000-8000-000000000004";
const RETAINED_BODY = "Source of a live question";
const RETIRED_BODY = "Body eligible for retirement";
const RETIRED_LATER_BODY = "Open through the first prune, then retired";
const AT = "2026-11-18T15:00:00.000Z";

interface Plan {
  readonly plan: { readonly baseHead: unknown; readonly retirementFiles: number };
  readonly planSha256: string;
}

/** The open state a prune must keep: holds, questions and the open originals with their bodies. */
function activeState(store: Store) {
  return {
    holds: listHolds(store),
    later: messageWithBody(store, RETIRED_LATER),
    questions: listQuestions(store),
    retained: messageWithBody(store, RETAINED),
  };
}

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

function fixture() {
  const { base, layout, root } = storeFixture();
  const context = { ...TEST_CONTEXT, clock: clockAt(AT), env: {}, layout };
  const use = <T>(action: (store: Store) => T): T => {
    const store = Store.forLayout(context, layout);
    try {
      return action(store);
    } finally {
      store.close();
    }
  };
  // One transaction per write, so the journal has several batch files to retire.
  use((store) =>
    sendMessage(store, COORDINATOR_ACTOR, { body: RETAINED_BODY, id: RETAINED, to: OWNER.role }),
  );
  use((store) => readInbox(store, OWNER));
  use((store) =>
    openQuestion(store, OWNER, {
      id: "capture-question",
      message: RETAINED,
      title: "Which capture should verify this work?",
    }),
  );
  use((store) =>
    setHold(store, OWNER, { id: "capture-hold", reason: "Preserve the boundary", scope: "role" }),
  );
  use((store) =>
    sendMessage(store, COORDINATOR_ACTOR, { body: RETIRED_BODY, id: RETIRED, to: OWNER.role }),
  );
  use((store) => closeMessage(store, OWNER, RETIRED));
  use((store) =>
    sendMessage(store, COORDINATOR_ACTOR, {
      body: RETIRED_LATER_BODY,
      id: RETIRED_LATER,
      to: OWNER.role,
    }),
  );

  const target = storePath(layout);
  const run = async (...args: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: root,
        env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
        err: (text) => (err += text),
        out: (text) => (out += text),
      },
      ["--root", root, "store", "prune", ...args],
    );
    return { code, err, out };
  };
  const json = async <T>(...args: string[]): Promise<T> => {
    const result = await run(...args);
    expect(result.code, result.err).toBe(EXIT_OK);
    return JSON.parse(result.out) as T;
  };
  const apply = (digest: string) => ["--apply", "--plan-sha256", digest];
  const session = (store: Store, key: string) =>
    recordSession(store, OWNER, { harness: "claude", key, version: "20.0.0" });
  return { apply, base, context, json, run, session, target, use };
}

/** The journal batch files, in name order. */
function batches(target: string): string[] {
  const directory = join(target, "journal", "batches");
  return readdirSync(directory)
    .sort()
    .map((file) => join(directory, file));
}

it("previews read-only, applies and resumes the same plan after partial retirement", async () => {
  const test = fixture();
  const oldBatches = batches(test.target);
  expect(oldBatches.length).toBeGreaterThan(2);
  const before = fileInventory(test.base);
  const activeBefore = test.use(activeState);
  expect(activeBefore).toMatchObject({
    holds: [{ id: "capture-hold", state: "active" }],
    later: { body: RETIRED_LATER_BODY, state: "sent" },
    questions: [{ id: "capture-question", state: "pending" }],
    retained: { body: RETAINED_BODY, state: "delivered" },
  });
  const head = test.use((store) => store.head());

  const plan = await test.json<Plan>();
  expect(plan).toMatchObject({
    budget: { admitted: true },
    kind: "file-history-prune",
    plan: { baseHead: head, proof: { stateEquivalent: true } },
    planSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    schema: 1,
  });
  expect(plan.plan.retirementFiles).toBeGreaterThan(0);
  expect(JSON.stringify(plan)).not.toContain(RETIRED_BODY);
  expect(JSON.stringify(plan)).not.toContain("journal/batches/");
  // A repeated preview names the same plan; the budget reflects current free space.
  expect(await test.json<Plan>()).toMatchObject({ plan: plan.plan, planSha256: plan.planSha256 });
  expect(fileInventory(test.base)).toEqual(before);

  // Interrupt physical retirement after the first old batch is removed.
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
    expect(await test.run(...test.apply(plan.planSha256))).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("rehearsal-interruption"),
      out: "",
    });
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
  expect(oldBatches.filter((path) => !existsSync(path))).toHaveLength(1);
  expect(readFileJournalFence(test.target)).toBeDefined();

  // The selected checkpoint already serves reads and writes in the interrupted state.
  test.use((store) => {
    expect(activeState(store)).toEqual(activeBefore);
    expect(test.session(store, "after-interruption").seq).toBe(head.seq + 1);
  });
  // The pending intent binds its own plan: another digest changes nothing.
  expect(await test.run(...test.apply("0".repeat(64)))).toMatchObject({
    code: EXIT_REFUSED,
    err: expect.stringContaining("history-prune-plan-changed"),
    out: "",
  });
  expect(oldBatches.filter((path) => !existsSync(path))).toHaveLength(1);

  const result = await test.json<{ result: Record<string, unknown> }>(
    ...test.apply(plan.planSha256),
  );
  expect(result).toMatchObject({
    kind: "file-history-prune",
    planSha256: plan.planSha256,
    result: { alreadyAbsent: 1, removed: plan.plan.retirementFiles - 1 },
  });
  expect(JSON.stringify(result)).not.toContain("journal/batches/");
  expect(oldBatches.filter((path) => existsSync(path))).toEqual([]);
  const after = fileInventory(test.base);
  expect(await test.json(...test.apply(plan.planSha256))).toEqual(result);
  expect(fileInventory(test.base)).toEqual(after);
  expect([...after.keys()].filter((path) => path.endsWith("history-prune-intent.json"))).toEqual(
    [],
  );
  expect(
    [...after.keys()].filter((file) => readFileSync(join(test.base, file)).includes(RETIRED_BODY)),
  ).toEqual([]);

  test.use((store) => {
    expect(activeState(store)).toEqual(activeBefore);
    expect(messageWithBody(store, RETIRED)).toMatchObject({ bodyExpired: true, state: "handled" });
    expect(messageWithBody(store, RETIRED)).not.toHaveProperty("body");
    expect(closeMessage(store, OWNER, RETIRED).duplicate).toBe(true);
  });

  // A later prune retires the body closed since the first one.
  test.use((store) => closeMessage(store, OWNER, RETIRED_LATER));
  const later = await test.json<Plan>();
  expect(later.planSha256).not.toBe(plan.planSha256);
  await test.json(...test.apply(later.planSha256));
  test.use((store) => {
    expect(listHolds(store)).toEqual(activeBefore.holds);
    expect(listQuestions(store)).toEqual(activeBefore.questions);
    expect(messageWithBody(store, RETAINED)).toEqual(activeBefore.retained);
    for (const id of [RETIRED, RETIRED_LATER]) {
      expect(messageWithBody(store, id)).toMatchObject({ bodyExpired: true, state: "handled" });
      expect(messageWithBody(store, id)).not.toHaveProperty("body");
    }
  });
  expect(
    [...fileInventory(test.base).keys()].filter((file) =>
      readFileSync(join(test.base, file)).includes(RETIRED_LATER_BODY),
    ),
  ).toEqual([]);
});

it("refuses a prune before staging when storage is full or its plan is stale", async () => {
  const test = fixture();
  const plan = await test.json<Plan>();
  const before = fileInventory(test.base);
  const available = fs.statfsSync(test.target, { bigint: true });
  const full = vi.spyOn(fs, "statfsSync").mockReturnValueOnce({ ...available, bavail: 0n });
  syncBuiltinESMExports();
  try {
    expect(await test.run(...test.apply(plan.planSha256))).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("history-prune-storage-limit"),
      out: "",
    });
  } finally {
    full.mockRestore();
    syncBuiltinESMExports();
  }
  expect(fileInventory(test.base)).toEqual(before);

  test.use((store) => test.session(store, "append-after-preview"));
  const appended = fileInventory(test.base);
  expect(await test.run(...test.apply(plan.planSha256))).toMatchObject({
    code: EXIT_REFUSED,
    err: expect.stringContaining("history-prune-plan-changed"),
    out: "",
  });
  expect(fileInventory(test.base)).toEqual(appended);
  expect(test.use(activeState).retained).toMatchObject({ body: RETAINED_BODY });
});
