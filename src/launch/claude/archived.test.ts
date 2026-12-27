import assert from "node:assert/strict";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { ARCHIVE_RECORD, writeRecords } from "../../adapters/claude/testFixture.ts";
import { runRestart } from "../sessions/restart.ts";
import { runStart } from "../sessions/start.ts";
import { runStop } from "../sessions/stop.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { id, workspace } from "../testing/workspace.ts";

const start = command(runStart);
const stop = command(runStop);
const restart = command(runRestart);

/** A running role that Claude leads and Codex works for, and one with Claude alone. */
async function running(t: TestContext) {
  const world = workspace(t, (dir) => [
    role(
      "ada",
      { cwd: join(dir, "ada") },
      { harness: "claude", conversation: id(1) },
      { harness: "codex", conversation: id(2) },
    ),
    role("ops", { cwd: dir }, { harness: "claude", conversation: id(3) }),
  ]);
  assert.equal((await world.run(start)).code, 0);
  const archive = (conversation: string) =>
    writeRecords(join(world.root, "home/.claude/projects/project"), conversation, [ARCHIVE_RECORD]);
  const leads = () => world.state.roles.map(({ sessions }) => sessions[0]!.name);
  return { ...world, archive, leads };
}

test("stopping an archived lead passes the lead to the live session of its role", async (t) => {
  const { archive, leads, run } = await running(t);
  archive(id(1));
  archive(id(3));
  const { code, report } = await run(stop, "--harness", "claude");
  assert.equal(code, 0);
  assert.deepEqual(
    report.leads.map(({ address, harness }: any) => [address, harness]),
    [["ada", "codex"]],
  );
  assert.deepEqual(leads(), ["ada-2", "ops"]);
});

test("stopping a lead that is not archived, or without a live successor, keeps it", async (t) => {
  const { archive, leads, run } = await running(t);
  assert.equal((await run(stop, "--name", "ada")).report.leads, undefined);
  archive(id(1));
  assert.equal((await run(stop, "--name", "ada-2")).code, 0);
  assert.equal((await run(stop, "--name", "ada")).report.leads, undefined);
  assert.deepEqual(leads(), ["ada", "ops"]);
});

test("only a command that names an archived session starts it", async (t) => {
  const { archive, frontend, run } = await running(t);
  archive(id(3));
  assert.equal((await run(stop, "--name", "ops")).code, 0);
  const names = ({ report }: any) => report.sessions.map(({ name }: any) => name);
  assert.deepEqual(names(await run(restart, "--all")), ["ada", "ada-2"]);
  assert.deepEqual(names(await run(start)), ["ada", "ada-2"]);
  assert.deepEqual(names(await run(start, "--harness", "claude")), ["ada"]);
  assert.equal(frontend("ops").running, false);
  assert.deepEqual(names(await run(start, "ops")), ["ops"]);
  assert.equal(frontend("ops").running, true);
});
