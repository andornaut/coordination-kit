import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";
import { codes, id, workspace } from "./testing/workspace.ts";

const start = command(runStart, "start");
const restart = command(runRestart, "restart");

/** A crew with a session of three harnesses, and one without any. */
const world = (t: TestContext, settings = {}) =>
  workspace(
    t,
    (dir) => [
      crew(
        "ada",
        { cwd: join(dir, "ada") },
        { harness: "claude", conversation: id(1) },
        { harness: "codex", conversation: id(2) },
        { harness: "pi", conversation: id(3) },
      ),
      crew("ops", { cwd: dir }),
    ],
    settings,
  );
const actions = (report: any) => report.sessions.map(({ action, name }: any) => [name, action]);

test("start without a harness resumes every session on its own harness and creates none", async (t) => {
  const { clients, run, state } = world(t);
  const { code, report } = await run(start);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ created, harness, state: shown }: any) => [harness, shown, created]),
    [
      ["claude", "live", false],
      ["codex", "live", false],
      ["pi", "live", false],
    ],
  );
  assert.deepEqual([clients.length, state.crews[1]!.sessions.length], [3, 0]);
  await assert.rejects(run(start, "ops"), /no session\. .*--harness HARNESS$/);
});

test("a server that does not start blocks only the sessions of its harness", async (t) => {
  const { ports, run } = world(t);
  ports.codexServerStart = () => {
    throw new Error("no binary");
  };
  const { code, report } = await run(start);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["session-blocked"]);
  assert.match(report.problems[0].message, /^no binary/);
  assert.deepEqual(
    report.sessions.map(({ state }: any) => state),
    ["live", "blocked", "live"],
  );
});

test("restart ends the selected sessions and resumes the same ones", async (t) => {
  const { clients, run, state } = world(t);
  await run(start);
  const before = structuredClone(state.crews[0]!.sessions.map(({ conversation }) => conversation));
  const { code, report } = await run(restart, "--session", "ada", "--session", "ada-3");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ action, endedBy, name, state: shown }: any) => [
      name,
      shown,
      action,
      endedBy,
    ]),
    [
      ["ada", "live", "launch-requested", "exit"],
      ["ada-3", "live", "launch-requested", "sigterm"],
    ],
  );
  assert.deepEqual(
    clients
      .filter(({ running }) => running)
      .map(({ pane }) => pane.window)
      .sort(),
    ["ada", "ada-2", "ada-3"],
  );
  assert.deepEqual(
    state.crews[0]!.sessions.map(({ conversation }) => conversation),
    before,
  );
});

test("restart --all pauses wakes and resumes them, and one that includes its caller is detached", async (t) => {
  const { client, ports, root, run, tmuxCalls } = world(t);
  installKit(root, "workspace-kit");
  await run(start);
  const all = await run(restart, "--all");
  assert.equal(all.code, 0, JSON.stringify(all.report.problems));
  assert.equal(all.report.sessions.length, 3);
  assert.deepEqual(all.report.wakes, { paused: false, resumed: true });
  ports.pid = client("ada").process.pid!;
  tmuxCalls.length = 0;
  const own = await run(restart, "--session", "ada");
  assert.deepEqual(actions(own.report), [["ada", undefined]]);
  assert.equal(own.report.sessions[0].state, "scheduled");
  const [scheduled] = tmuxCalls.filter(([name]) => name === "run-shell");
  const output = join(root, ".workspace-kit/detached-output.log");
  assert.equal(own.report.detachedOutput, output);
  assert.ok(
    scheduled![2]!.endsWith(`'restart' '--session' 'ada' >'${output}' 2>&1`),
    scheduled![2],
  );
  assert.ok(client("ada").running);
});

test("restart with a selection that matches no session starts and stops nothing", async (t) => {
  const { launches, ports, run, state } = world(t, { delivery: { managed: true } });
  const delivery: string[][] = [];
  ports.dk = (args) => {
    delivery.push(args);
    return { status: 1, stdout: "", stderr: "unused" };
  };
  state.paused = true;
  for (const selection of [["--harness", "mistral"], ["ops"]]) {
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(restart, ...selection);
    assert.equal(code, 0, JSON.stringify(report.problems));
    assert.deepEqual([report.sessions, report.runner, report.wakes], [[], null, null]);
  }
  assert.deepEqual([launches(), delivery, state.paused], [[], [], true]);
});

test("a session that does not stop is reported as blocked, although it still runs", async (t) => {
  const { client, ports, run } = world(t);
  await run(start);
  const found = client("ada");
  ports.signal = () => {
    throw new Error("not permitted");
  };
  ["C-c", "C-d"].forEach((key) => found.ignored.add(key));
  const { code, report } = await run(restart, "--session", "ada");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].state, "blocked");
  assert.match(report.problems[0].message, /not permitted/);
  assert.ok(found.running);
});

test("start deletes the private files of conversations that no session has", async (t) => {
  const { root, run, state } = world(t);
  state.crews[0]!.sessions[0]!.clearedFrom = [id(8)];
  const frontends = join(root, ".workspace-kit", "session-frontends");
  const instructions = join(root, ".workspace-kit", "session-instructions");
  for (const directory of [frontends, instructions]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const file = (conversation: string) => join(frontends, `${conversation}.registration.json`);
  for (const path of [
    file(id(8)),
    file(id(9)),
    join(frontends, "notes"),
    join(instructions, `${id(9)}-old.md`),
    join(instructions, `${id(1)}-${"0".repeat(64)}.md`),
  ]) {
    writeFileSync(path, "{}");
  }
  await run(start);
  assert.deepEqual([existsSync(file(id(8))), existsSync(file(id(9)))], [true, false]);
  assert.ok(existsSync(join(frontends, "notes")));
  const left = readdirSync(instructions).map((name) => name.slice(0, 36));
  assert.deepEqual([...new Set(left)].sort(), [id(1), id(2), id(3)]);
  assert.ok(!existsSync(join(instructions, `${id(1)}-${"0".repeat(64)}.md`)));
});
