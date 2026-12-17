import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_OK, EXIT_REFUSED } from "../../core/cli/io.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store, storeRoot } from "../../store/db.ts";
import { closeMessage, readInbox, sendMessage } from "../../store/messages/messages.ts";
import { wakeRecipient } from "../../store/messages/wake.ts";
import { recordSession } from "../../store/sessions/handoffs.ts";
import { ART, COORDINATOR, fakeCodex, GAME, storeFixture } from "../../store/testStore.ts";

it("removes a wake's own receipt, sweeps earlier releases' receipts and keeps the deprecated retirement", async () => {
  const { layout, root } = storeFixture();
  const coordinator = { nativeId: COORDINATOR, role: "game-coordinator" };
  const recipient = { nativeId: ART, role: `${GAME}/art` };
  const id = "00000000-0000-4000-8000-000000000291";
  const legacy = "00000000-0000-4000-8000-000000000292";
  const lockOnly = "00000000-0000-4000-8000-000000000293";
  const ambiguous = "00000000-0000-4000-8000-000000000294";
  const checkpointed = "00000000-0000-4000-8000-000000000295";
  const directory = join(storeRoot(layout), "wake", "codex");
  const receiptOf = (wake: string) => join(directory, `${wake}.json`);
  const bytes = (wake: string) => Buffer.from(`${JSON.stringify({ status: "accepted", wake })}\n`);
  let wake: string;
  const store = Store.forLayout(TEST_CONTEXT, layout);
  try {
    const codex = fakeCodex(ART);
    recordSession(store, coordinator, {
      cwd: root,
      harness: "claude",
      key: "retirement-fixture",
      version: "fixture",
    });
    sendMessage(store, coordinator, {
      body: "A fixture original",
      id,
      to: recipient.role,
    });
    const result = await wakeRecipient(
      {
        env: {},
        layout,
        ports: { connect: () => Promise.resolve(codex.client) },
        store,
      },
      recipient.role,
    );
    expect(result.status).toBe("accepted");
    wake = result.wake!;
    expect(codex.adds()).toHaveLength(1);
    expect(existsSync(receiptOf(wake))).toBe(false);
    expect(existsSync(`${receiptOf(wake)}.lock`)).toBe(false);
    readInbox(store, recipient);
    closeMessage(store, recipient, id);
    // Earlier releases left receipts and locks behind their stored completions.
    const complete = (completed: string, outcome: string, receipt?: Buffer) =>
      store.append({
        actor: { nativeId: null, role: null },
        key: `wake.completed:${completed}`,
        kind: "wake.completed",
        payload: {
          blocker: null,
          ...(receipt === undefined
            ? {}
            : {
                codexReceipt: {
                  queueId: `queue-${completed}`,
                  receiptSha256: createHash("sha256").update(receipt).digest("hex"),
                  recipient: ART,
                  status: "accepted",
                  textSha256: "b".repeat(64),
                },
              }),
          detail: null,
          outcome,
          role: recipient.role,
          wake: completed,
        },
      });
    complete(legacy, "accepted", bytes(legacy));
    complete(lockOnly, "accepted");
    complete(ambiguous, "ambiguous");
    complete(checkpointed, "accepted", bytes(checkpointed));
  } finally {
    store.close();
  }
  for (const left of [legacy, ambiguous, checkpointed]) {
    writeFileSync(receiptOf(left), bytes(left));
  }
  for (const left of [legacy, lockOnly, ambiguous, checkpointed]) {
    writeFileSync(`${receiptOf(left)}.lock`, "");
  }

  const prune = async (...args: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: root,
        env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
        err: (line) => (err += line),
        out: (line) => (out += line),
      },
      ["--root", root, "store", "prune", ...args],
    );
    return { code, err, out };
  };

  // The deprecated retirement of a receipt already gone is a no-op.
  const gone = await prune("--retire-wake-receipt", wake);
  expect(gone.code, gone.err).toBe(EXIT_OK);
  expect(JSON.parse(gone.out)).toMatchObject({ present: false, wake });
  const goneApply = await prune(
    ...["--apply", "--retire-wake-receipt", wake, "--plan-sha256", "c".repeat(64)],
  );
  expect(goneApply.code, goneApply.err).toBe(EXIT_OK);
  expect(JSON.parse(goneApply.out)).toMatchObject({ alreadyAbsent: true, removed: false });
  // A present receipt still needs its proof checkpointed.
  expect(await prune("--retire-wake-receipt", checkpointed)).toMatchObject({
    code: EXIT_REFUSED,
    err: expect.stringContaining("codex-receipt-proof-not-checkpointed"),
  });

  // The preview counts the redundant files; the apply removes them in one pass.
  const sweep = { kept: 1, locks: 3, receipts: 2 };
  const journalPreview = await prune();
  expect(journalPreview.code, journalPreview.err).toBe(EXIT_OK);
  expect(JSON.parse(journalPreview.out)).toMatchObject({ wakeReceipts: sweep });
  expect(existsSync(receiptOf(legacy))).toBe(true);
  const reset = await prune("--apply", "--plan-sha256", JSON.parse(journalPreview.out).planSha256);
  expect(reset.code, reset.err).toBe(EXIT_OK);
  expect(JSON.parse(reset.out)).toMatchObject({ wakeReceipts: sweep });
  for (const removed of [legacy, lockOnly, checkpointed]) {
    expect(existsSync(receiptOf(removed))).toBe(false);
    expect(existsSync(`${receiptOf(removed)}.lock`)).toBe(false);
  }
  // An unknown outcome keeps its receipt and lock.
  expect(readFileSync(receiptOf(ambiguous))).toEqual(bytes(ambiguous));
  expect(existsSync(`${receiptOf(ambiguous)}.lock`)).toBe(true);
  const repeated = await prune();
  expect(JSON.parse(repeated.out)).toMatchObject({
    wakeReceipts: { kept: 1, locks: 0, receipts: 0 },
  });
});
