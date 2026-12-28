import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import { claudeFixture } from "../adapters/claude/testFixture.ts";
import { withStore } from "../store/testStore.ts";
import { cliAt } from "../testCli.ts";
import { lostState } from "./lostState.ts";

const found = (layout: Parameters<typeof lostState>[0]) =>
  lostState(layout).map(({ code, subject }) => [code, subject]);

it("reports a missing registry only when the store has sessions", async () => {
  const { layout } = claudeFixture();
  expect(lostState(layout)).toEqual([]);
  rmSync(layout.registryFile);
  withStore(layout, () => undefined);
  expect(lostState(layout)).toEqual([]);
  const env = { CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000f7" };
  const joined = await cliAt(layout.root, layout.root, env)("session", "join", "game-coordinator");
  expect(joined.code, joined.err).toBe(0);
  expect(lostState(layout)).toEqual([]);
  rmSync(layout.registryFile);
  expect(found(layout)).toEqual([["state-missing", ".coordination-kit/registry.json"]]);
});

it("reports a missing state folder where the workspace was set up, and not in a fresh clone", () => {
  const { layout } = claudeFixture();
  rmSync(layout.varDir, { force: true, recursive: true });
  expect(lostState(layout)).toEqual([]);
  const exclude = join(layout.root, ".git", "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, "/.worktrees/\n");
  expect(found(layout)).toEqual([["state-missing", ".coordination-kit"]]);
  // What the next step, `init`, leaves ends it.
  mkdirSync(layout.varDir);
  writeFileSync(join(layout.varDir, "init.lock"), "");
  expect(lostState(layout)).toEqual([]);
});
