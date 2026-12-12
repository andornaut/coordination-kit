import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { appLayout } from "../core/configuration/layout.ts";
import { TEST_CLOCK, writeFixtureJson } from "../core/testFixtures.ts";
import { updateRegistry } from "../registry/store.ts";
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
