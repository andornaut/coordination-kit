import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { ARCHIVE_RECORD, writeRecords } from "../../adapters/claude/testFixture.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { codes, id, workspace } from "../testing/workspace.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { runStop, scheduleStop } from "./stop.ts";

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

test("a stop passes the lead also from an archived Codex or Pi Roam session", async (t) => {
  for (const harness of ["codex", "pi-roam"]) {
    const { roam, root, run, state } = workspace(t, (dir) => [
      role("ada", { cwd: join(dir, "ada") }),
    ]);
    const leads = () => state.roles[0]!.sessions.map((session) => session.harness)[0];
    for (const each of [harness, "claude"]) {
      // eslint-disable-next-line no-await-in-loop -- the first session leads
      const { code, report } = await run(start, "ada", "--harness", each);
      assert.equal(code, 0, JSON.stringify(report.problems));
    }
    assert.equal(leads(), harness);
    if (harness === "codex") {
      const archive = join(root, "home/.codex/archived_sessions");
      mkdirSync(archive, { recursive: true });
      const { conversation } = state.roles[0]!.sessions[0]!;
      writeFileSync(join(archive, `rollout-2026-12-25T10-00-00-${conversation}.jsonl`), "");
    } else {
      [...roam.sessions.values()][0]!.state = "archived";
    }
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(stop, "ada", "--harness", harness);
    assert.equal(code, 0, JSON.stringify(report.problems));
    assert.equal(leads(), "claude", harness);
  }
});

test("stopping a lead that is not archived, or without a live successor, keeps it", async (t) => {
  const { archive, leads, run } = await running(t);
  assert.equal((await run(stop, "--name", "ada")).report.leads, undefined);
  archive(id(1));
  assert.equal((await run(stop, "--name", "ada-2")).code, 0);
  assert.equal((await run(stop, "--name", "ada")).report.leads, undefined);
  assert.deepEqual(leads(), ["ada", "ops"]);
});

test("a scheduled stop leaves a session to which the user returned while it waited", async (t) => {
  const { archive, clock, frontend, leads, ports, root, run, tmuxCalls } = await running(t);
  archive(id(1));
  scheduleStop(ports, root, "ada");
  const [, mark] = / (COORDINATION_KIT_DETACHED=\S+) .* session stop ada --harness claude /.exec(
    tmuxCalls.at(-1)!.at(-1)!,
  )!;
  const [name, value] = mark!.split("=");
  ports.env = { ...ports.env, [name!]: value };
  const ada = frontend("ada");
  ada.busy = true;
  clock.at(clock.now() + 20_000, () => {
    ada.busy = false;
    writeRecords(join(root, "home/.claude/projects/project"), id(1), [
      ARCHIVE_RECORD,
      { subtype: "bridge_status", type: "system" },
    ]);
  });
  const { report } = await run(stop, "--name", "ada");
  assert.match(report.sessions[0].reason, /no longer archived/);
  assert.deepEqual([ada.running, leads()], [true, ["ada", "ops"]]);

  archive(id(1));
  assert.equal((await run(stop, "--name", "ada")).code, 0);
  assert.deepEqual([ada.running, leads()], [false, ["ada-2", "ops"]]);
});

test("only a command that names an archived session starts it", async (t) => {
  const { archive, frontend, run } = await running(t);
  archive(id(3));
  assert.equal((await run(stop, "--name", "ops")).code, 0);
  const names = ({ report }: any) => report.sessions.map(({ name }: any) => name);
  assert.deepEqual(names(await run(restart, "--all")), ["ada", "ada-2"]);
  const all = await run(start);
  assert.deepEqual([all.code, names(all)], [0, ["ada", "ada-2"]]);
  assert.deepEqual(codes({ problems: all.report.warnings }), ["session-archived"]);
  assert.match(all.report.warnings[0].message, /run session start ops --harness claude$/);
  assert.deepEqual(names(await run(start, "--harness", "claude")), ["ada"]);
  assert.equal(frontend("ops").running, false);
  assert.deepEqual(names(await run(start, "ops")), ["ops"]);
  assert.equal(frontend("ops").running, true);
});

test("a start of all leaves a Pi Roam session that the user archived, and starts a stopped one", async (t) => {
  const { ports, roam, run } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }),
    role("ops", { cwd: dir }),
  ]);
  assert.equal((await run(start, "--harness", "pi-roam")).code, 0);
  const states = () => [...roam.sessions.values()].map(({ name, state }) => [name, state]);
  assert.equal((await run(stop, "ops")).code, 0);
  [...roam.sessions.values()].find(({ name }) => name === "ada")!.state = "archived";
  // The server that a start brings up is the first to tell what is archived.
  roam.failure = "it does not run";
  ports.piRoamStart = () => (roam.failure = undefined);
  const { code, report } = await run(start);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(states(), [
    ["ada", "archived"],
    ["ops", "idle"],
  ]);
  assert.deepEqual(
    report.warnings.map(({ code: found, subject }: any) => [found, subject]),
    [["session-archived", "ada (pi-roam)"]],
  );
  // A stop of all does not make the archive of the user its own.
  assert.equal((await run(stop, "--all")).code, 0);
  assert.equal((await run(restart, "--all")).code, 0);
  assert.deepEqual(states()[0], ["ada", "archived"]);
  assert.equal((await run(start, "ada")).code, 0);
  assert.deepEqual(states()[0], ["ada", "idle"]);
});

test("a start that names an archived session which still runs launches it again once it is idle", async (t) => {
  const { archive, frontend, launches, run } = await running(t);
  archive(id(3));
  const before = launches().length;
  frontend("ops").busy = true;
  const refused = await run(start, "ops");
  assert.equal(refused.code, 1);
  assert.match(
    refused.report.sessions[0].reason,
    /It is archived and still runs.*session restart ops/,
  );
  assert.deepEqual([frontend("ops").running, launches().length], [true, before]);
  frontend("ops").busy = false;
  const { code, report } = await run(start, "ops");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.equal(report.sessions[0].action, "started");
  assert.equal(launches().length, before + 1);
  assert.equal(frontend("ops").running, true);
});
