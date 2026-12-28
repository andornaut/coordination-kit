import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { runningClient } from "../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../adapters/shared/wakeFile.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import type { Layout } from "../core/configuration/layout.ts";
import { workspaceWakePaused } from "../core/configuration/workspaceWake.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { storePath } from "../store/db.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { COORDINATOR, storeFixture, withStore } from "../store/testStore.ts";
import { cliAt } from "../testCli.ts";

const TECH_ADDRESS = "archies-dog-walks/tech";

function setup() {
  const { layout, root } = storeFixture();
  return { layout, operator: cliAt(root, root, {}) };
}

/** A message to the address `to`, stored without a wake. */
function store(layout: Layout, id: string, to = TECH_ADDRESS): void {
  withStore(layout, (opened) =>
    sendMessage(
      opened,
      { conversation: COORDINATOR, address: "game-coordinator" },
      { body: "Waiting.", id, to },
    ),
  );
}

it("pauses and resumes workspace wakes, which status reports", async () => {
  const { operator } = setup();
  const paused = async () => (await operator("status")).json!.wakes;
  expect(await paused()).toEqual({ paused: false });
  const pausedOnce = { code: EXIT_OK, err: "", json: { paused: true, schema: 1 } };
  expect(await operator("wake", "pause")).toMatchObject(pausedOnce);
  expect(await operator("wake", "pause")).toMatchObject(pausedOnce);
  expect(await paused()).toEqual({ paused: true });
  expect(await operator("wake", "resume")).toMatchObject({
    code: EXIT_OK,
    err: "",
    json: { paused: false, schema: 2, wakes: [] },
  });
  expect(await paused()).toEqual({ paused: false });
  expect((await operator("wake", "pause", "--extra")).code).toBe(EXIT_USAGE);
});

it("keeps wakes paused when the store cannot be opened", async () => {
  const { layout, operator } = setup();
  expect((await operator("wake", "pause")).json).toMatchObject({ paused: true });
  store(layout, "00000000-0000-4000-8000-000000000002");
  writeFileSync(join(storePath(layout), "journal", "batches", "stray"), "");
  expect(await operator("wake", "resume")).toMatchObject({ code: EXIT_REFUSED });
  expect(workspaceWakePaused(layout)).toBe(true);
});

it("wakes the sessions that have messages waiting when wakes resume", async () => {
  const { layout, operator } = setup();
  await runningClient(layout, "archie-tech");
  expect((await operator("wake", "pause")).json).toMatchObject({ paused: true });
  // A message sent while wakes pause waits with no wake.
  store(layout, "00000000-0000-4000-8000-000000000001");
  expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(false);
  expect(await operator("wake", "resume")).toMatchObject({
    code: EXIT_OK,
    err: "",
    json: { paused: false, schema: 2, wakes: [{ address: TECH_ADDRESS, status: "accepted" }] },
  });
  expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(true);
});

it("wakes a session with a one-off task when wakes resume", async () => {
  const { layout, operator } = setup();
  const address = `${TECH_ADDRESS}/task-1`;
  registerSessions(layout, [{ address, conversation: "00000000-0000-4000-8000-0000000000fa" }]);
  await runningClient(layout, "archie-tech-task-1");
  store(layout, "00000000-0000-4000-8000-000000000001", address);
  expect((await operator("wake", "resume")).json).toMatchObject({
    wakes: [{ address, status: "accepted" }],
  });
});
