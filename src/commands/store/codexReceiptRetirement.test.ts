import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK } from "../../core/cli/io.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store, storeRoot } from "../../store/db.ts";
import { closeMessage, readInbox, sendMessage } from "../../store/messages/messages.ts";
import { wakeRecipient } from "../../store/messages/wake.ts";
import { recordSession } from "../../store/sessions/handoffs.ts";
import { ART, COORDINATOR, fakeCodex, GAME, storeFixture } from "../../store/testStore.ts";

it("retires an exact terminal Codex receipt only after the proof is checkpointed", async () => {
  const { layout, root } = storeFixture();
  const coordinator = { nativeId: COORDINATOR, role: "game-coordinator" };
  const recipient = { nativeId: ART, role: `${GAME}/art` };
  const id = "00000000-0000-4000-8000-000000000291";
  const legacy = "00000000-0000-4000-8000-000000000292";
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
      intent: "queue",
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
    readInbox(store, recipient);
    closeMessage(store, recipient, id);
    store.append({
      actor: { nativeId: null, role: null },
      key: `wake.completed:${legacy}`,
      kind: "wake.completed",
      payload: {
        blocker: null,
        detail: null,
        outcome: "accepted",
        role: recipient.role,
        wake: legacy,
      },
    });
    expect(codex.adds()).toHaveLength(1);
  } finally {
    store.close();
  }
  const path = join(storeRoot(layout), "wake", "codex", `${wake}.json`);
  const legacyPath = join(storeRoot(layout), "wake", "codex", `${legacy}.json`);
  const receipt = readFileSync(path);
  writeFileSync(legacyPath, receipt);
  writeFileSync(`${legacyPath}.lock`, "");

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
      ["--root", root, "store", "history", "prune", ...args],
    );
    return { code, err, out };
  };
  const flagged = ["--retire-wake-receipt", wake];
  expect(await prune(...flagged)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("codex-receipt-proof-not-checkpointed"),
  });
  const journalPreview = await prune();
  expect(journalPreview.code, journalPreview.err).toBe(EXIT_OK);
  const approval = ["--approval", "decision-1"];
  const reset = await prune(
    "--apply",
    ...approval,
    "--plan-sha256",
    JSON.parse(journalPreview.out).planSha256,
  );
  expect(reset.code, reset.err).toBe(EXIT_OK);
  expect(await prune("--retire-wake-receipt", legacy)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("codex-receipt-proof-required"),
  });
  expect(existsSync(legacyPath)).toBe(true);

  const preview = await prune(...flagged);
  expect(preview.code, preview.err).toBe(EXIT_OK);
  expect(JSON.parse(preview.out)).toMatchObject({ plan: { wake }, present: true });
  const apply = [
    "--apply",
    ...approval,
    ...flagged,
    "--plan-sha256",
    JSON.parse(preview.out).planSha256,
  ];
  writeFileSync(path, Buffer.concat([receipt, Buffer.from(" ")]));
  expect(await prune(...apply)).toMatchObject({
    code: EXIT_INVALID,
    err: expect.stringContaining("codex-receipt-changed"),
  });
  expect(existsSync(path)).toBe(true);
  writeFileSync(path, receipt);
  const removed = await prune(...apply);
  expect(removed.code, removed.err).toBe(EXIT_OK);
  expect(JSON.parse(removed.out)).toMatchObject({ alreadyAbsent: false, removed: true });
  expect(existsSync(path)).toBe(false);
  expect(existsSync(`${path}.lock`)).toBe(true);
  const repeated = await prune(...apply);
  expect(repeated.code, repeated.err).toBe(EXIT_OK);
  expect(JSON.parse(repeated.out)).toMatchObject({ alreadyAbsent: true, removed: false });
});
