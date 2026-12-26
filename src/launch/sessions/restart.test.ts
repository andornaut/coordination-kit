import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { command } from "../testing/command.ts";
import { crew } from "../testing/coordinationKit.ts";
import { installKit } from "../testing/installedKit.ts";
import { codes, id, workspace } from "../testing/workspace.ts";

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
  const { frontends, run, state } = world(t);
  const { code, report } = await run(start);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ action, harness, state: shown }: any) => [harness, shown, action]),
    [
      ["claude", "live", "started"],
      ["codex", "live", "started"],
      ["pi", "live", "started"],
    ],
  );
  assert.deepEqual([frontends.length, state.crews[1]!.sessions.length], [3, 0]);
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
  const { frontends, run, state } = world(t);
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
      ["ada", "live", "started", "exit"],
      ["ada-3", "live", "started", "sigterm"],
    ],
  );
  assert.deepEqual(
    frontends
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
  const { frontend, ports, root, run, tmuxCalls } = world(t);
  installKit(root, "workspace-kit");
  await run(start);
  const all = await run(restart, "--all");
  assert.equal(all.code, 0, JSON.stringify(all.report.problems));
  assert.equal(all.report.sessions.length, 3);
  assert.deepEqual(all.report.wakes, { paused: false, resumed: true });
  ports.pid = frontend("ada").process.pid!;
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
  assert.ok(frontend("ada").running);
});

test("restart with a selection that matches no session starts and stops nothing", async (t) => {
  const { launches, ports, run, state } = world(t, { delivery: { managed: true } });
  const delivery: string[][] = [];
  ports.dk = (args) => {
    delivery.push(args);
    return { status: 1, stdout: "", stderr: "unused" };
  };
  state.paused = true;
  for (const selection of [["--harness", "vibe"], ["ops"]]) {
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(restart, ...selection);
    assert.equal(code, 0, JSON.stringify(report.problems));
    assert.deepEqual([report.sessions, report.runner, report.wakes], [[], null, null]);
  }
  assert.deepEqual([launches(), delivery, state.paused], [[], [], true]);
});

test("restart stops nothing when its start would refuse a notify address", async (t) => {
  const { frontend, root, run } = world(t);
  await run(start);
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 7, tmuxSessionSuffix: "fixture", delivery: { notify: ["nobody"] } }),
  );
  await assert.rejects(run(restart, "--session", "ada"), /no crew or app nobody/);
  assert.ok(frontend("ada").running);
});

test("a restart whose start fails says that the sessions are stopped", async (t) => {
  const { ck, frontend, ports, root, run } = world(t);
  await run(start);
  ports.ck = (root, args, env) =>
    args.join(" ").startsWith("crew check")
      ? { status: 2, stdout: "", stderr: "store locked" }
      : ck(root, args, env);
  const failure = await run(restart, "--session", "ada").catch(String);
  assert.match(
    String(failure),
    /^Error: The sessions were stopped, but the start failed: .*store locked\. Run workspace-kit start --session ada /,
  );
  assert.ok(String(failure).endsWith(` --root '${root}'`));
  assert.equal(frontend("ada").running, false);
});

test("restart takes the lock once, so no other command runs between its stop and its start", async (t) => {
  const { root, run } = world(t);
  await run(start);
  const bin = join(root, "bin");
  const log = join(root, "flock.log");
  mkdirSync(bin);
  const { PATH = "" } = process.env;
  writeFileSync(
    join(bin, "flock"),
    `#!/bin/sh\necho "$2" >>'${log}'\nPATH='${PATH}' exec flock "$@"\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}${delimiter}${PATH}`);
  t.onTestFinished(() => void vi.unstubAllEnvs());
  const { code, report } = await run(restart, "--session", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["10"]);
});

test("a session that does not stop is reported as blocked, although it still runs", async (t) => {
  const { frontend, ports, run } = world(t);
  await run(start);
  const found = frontend("ada");
  ports.signal = () => {
    throw new Error("not permitted");
  };
  ["C-c", "C-d"].forEach((key) => found.ignored.add(key));
  const { code, report } = await run(restart, "--session", "ada");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].state, "blocked");
  assert.match(report.problems[0].message, /not permitted/);
  assert.ok(found.running);
  // The start blocks it too, for a reason that the stop explains.
  found.process.mode = "bypass";
  const both = await run(restart, "--session", "ada");
  assert.deepEqual(both.report.problems, report.problems);
});

test("start deletes the private files of conversations that no session has", async (t) => {
  const { root, run, state } = world(t);
  state.crews[0]!.sessions[0]!.clearedFrom = [id(8)];
  const frontends = join(root, ".workspace-kit", "session-frontends");
  const instructions = join(root, ".workspace-kit", "startup-instructions");
  for (const directory of [frontends, instructions]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const file = (conversation: string) => join(frontends, `${conversation}.registration.json`);
  for (const path of [
    file(id(8)),
    file(id(9)),
    join(frontends, "notes"),
    join(instructions, `${id(9)}-old.md`),
  ]) {
    writeFileSync(path, "{}");
  }
  await run(start);
  assert.deepEqual([existsSync(file(id(8))), existsSync(file(id(9)))], [true, false]);
  assert.ok(existsSync(join(frontends, "notes")));
  const left = readdirSync(instructions).map((name) => name.slice(0, 36));
  assert.deepEqual([...new Set(left)].sort(), [id(1), id(2), id(3)]);
});
