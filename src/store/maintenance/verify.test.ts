import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { sendMessage } from "../messages/messages.ts";
import { GAME, storeFixture } from "../testStore.ts";
import { storeVerify } from "./verify.ts";

/** Every path under `directory` with its mode and, for a file, its bytes. */
function snapshot(directory: string): [string, number, string | null][] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => {
      const stat = statSync(path);
      return [path, stat.mode, stat.isFile() ? readFileSync(path, "hex") : null];
    });
}

it("verifies a store it cannot write, and changes nothing", async () => {
  const { layout } = storeFixture();
  const context = { ...TEST_CONTEXT, layout };
  const store = Store.forLayout(context, layout);
  const sender = { conversation: null, address: "game-coordinator" };
  for (const n of [1, 2]) {
    const id = `00000000-0000-4000-8000-0000000000e${n}`;
    sendMessage(store, sender, { body: "Ready.", id, to: `${GAME}/tech` });
  }
  store.close();
  const paths = snapshot(layout.varDir).map(([path]) => path);
  onTestFinished(() => paths.forEach((path) => chmodSync(path, 0o700)));
  paths.forEach((path) => chmodSync(path, statSync(path).mode & 0o555));
  const before = snapshot(layout.varDir);
  expect(await storeVerify(context)).toMatchObject({ events: 2, head: { seq: 2 }, verified: true });
  expect(snapshot(layout.varDir)).toEqual(before);
});

it("verifies no events without creating a store", async () => {
  const { layout } = storeFixture();
  const before = snapshot(layout.varDir);
  expect(await storeVerify({ ...TEST_CONTEXT, layout })).toMatchObject({
    events: 0,
    head: { seq: 0 },
  });
  expect(snapshot(layout.varDir)).toEqual(before);
  expect(existsSync(join(layout.varDir, "coordination"))).toBe(false);
});
