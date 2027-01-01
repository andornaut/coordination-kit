import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import { writeUserConfig } from "../../core/testFixtures.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { writeSettings } from "../testing/settings.ts";
import { codes, id, workspace } from "../testing/workspace.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";

const start = command(runStart);
const restart = command(runRestart);

/** A role with a session of three harnesses, and one without any. */
const world = (t: TestContext, settings = {}) =>
  workspace(
    t,
    (dir) => [
      role(
        "ada",
        { cwd: join(dir, "ada") },
        { harness: "claude", conversation: id(1) },
        { harness: "codex", conversation: id(2) },
        { harness: "pi", conversation: id(3) },
      ),
      role("ops", { cwd: dir }),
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
  assert.deepEqual([frontends.length, state.roles[1]!.sessions.length], [3, 0]);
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
  const before = structuredClone(state.roles[0]!.sessions.map(({ conversation }) => conversation));
  const { code, report } = await run(restart, "--name", "ada", "--name", "ada-3");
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
      .map(({ pane }) => pane.name)
      .sort(),
    ["ada", "ada-2", "ada-3"],
  );
  assert.deepEqual(
    state.roles[0]!.sessions.map(({ conversation }) => conversation),
    before,
  );
});

test("restart --all pauses wakes and resumes them, and one that includes its caller is detached", async (t) => {
  const { frontend, ports, root, run, tmuxCalls } = world(t);
  await run(start);
  const all = await run(restart, "--all");
  assert.equal(all.code, 0, JSON.stringify(all.report.problems));
  assert.equal(all.report.sessions.length, 3);
  assert.deepEqual(all.report.wakes, { paused: false, resumed: true });
  ports.pid = frontend("ada").process.pid!;
  tmuxCalls.length = 0;
  const own = await run(restart, "--name", "ada");
  assert.deepEqual(actions(own.report), [["ada", undefined]]);
  assert.equal(own.report.sessions[0].state, "scheduled");
  const [scheduled] = tmuxCalls.filter(([name]) => name === "run-shell");
  const output = join(root, ".coordination-kit/launch/detached-output.log");
  assert.equal(own.report.detachedOutput, output);
  assert.ok(
    scheduled![2]!.endsWith(`session restart ada --harness claude >${output} 2>&1`),
    scheduled![2],
  );
  assert.ok(frontend("ada").running);
});

test("restart --all restarts each idle session, and resumes the wakes although one stays busy", async (t) => {
  const { clock, frontend, run, state } = world(t);
  await run(start);
  frontend("ada").busy = true;
  const began = clock.now();
  const seen: unknown[] = [];
  const codex = frontend("ada-2");
  clock.at(began + 300000, () => seen.push(state.paused, codex.running, frontend("ada-2").running));
  const { code, report } = await run(restart, "--all");
  assert.equal(code, 1);
  assert.deepEqual(seen, [true, false, true], "wakes wait for the last session");
  assert.deepEqual(codes(report), ["session-blocked"]);
  assert.match(report.sessions[0].reason, /keeps running\. Use --now to restart it/);
  assert.deepEqual(actions(report).slice(1), [
    ["ada-2", "started"],
    ["ada-3", "started"],
  ]);
  assert.deepEqual(
    frontend("ada").received.filter((key) => key !== "Enter"),
    [],
  );
  assert.deepEqual(report.wakes, { paused: false, resumed: true });
});

test("restart --all leaves the wakes to the detached restart of its caller", async (t) => {
  const { frontend, ports, run, state } = world(t);
  await run(start);
  ports.pid = frontend("ada").process.pid!;
  const { code, report } = await run(restart, "--all");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(
    report.sessions.map(({ state: shown }: any) => shown),
    ["scheduled", "live", "live"],
  );
  assert.deepEqual([report.wakes.paused, state.paused], [true, true]);
  ports.pid = 1;
  const detached = await run(restart, "--name", "ada");
  assert.deepEqual(detached.report.wakes, { paused: false, resumed: true });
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
  writeSettings(root, { delivery: { notify: ["nobody"] } });
  await assert.rejects(run(restart, "--name", "ada"), /no role or project nobody/);
  assert.ok(frontend("ada").running);
});

test("restart uses the user's configuration, and stops nothing when it is refused", async (t) => {
  const { frontend, ports, root, run, tmuxCalls } = world(t);
  await run(start);
  const file = writeUserConfig({
    launch: { mode: "bypass" },
    trustedParents: [join(root, "..")],
  });
  chmodSync(file, 0o666);
  await assert.rejects(run(restart, "--name", "ada"), /config\.json: writable by group or others$/);
  assert.ok(frontend("ada").running);
  chmodSync(file, 0o600);
  const granted: string[] = [];
  ports.codexTrust = async (_socket, directory, grant) => {
    if (grant) {
      granted.push(directory);
    }
    return granted.includes(directory);
  };
  ports.ask = undefined;
  const { code, report } = await run(restart, "--harness", "codex");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(granted, [root, join(root, "ada")]);
  // A detached command reads the same file, whatever the environment of the tmux server.
  ports.pid = frontend("ada").process.pid!;
  tmuxCalls.length = 0;
  await run(restart, "--name", "ada");
  const [scheduled] = tmuxCalls.filter(([name]) => name === "run-shell");
  assert.ok(
    scheduled!.join(" ").includes(` XDG_CONFIG_HOME=${process.env.XDG_CONFIG_HOME} `),
    scheduled!.join(" "),
  );
});

test("a restart whose start fails says that the sessions are stopped", async (t) => {
  const { ck, frontend, root, run } = world(t);
  await run(start);
  ck.sessionCheck = async () => {
    throw new Error("store locked");
  };
  const failure = await run(restart, "--name", "ada").catch(String);
  assert.match(
    String(failure),
    /^Error: The sessions were stopped, but the start failed: .*store locked\. Run node /,
  );
  assert.ok(String(failure).endsWith(` --workspace ${root} session start ada --harness claude`));
  assert.equal(frontend("ada").running, false);
});

// macOS takes the lock without a command that could count it.
test.skipIf(process.platform === "darwin")(
  "restart takes the lock once, so no other command runs between its stop and its start",
  async (t) => {
    const { root, run } = world(t);
    // An update has a lock of its own.
    writeUserConfig({ autoUpdate: false });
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
    const { code, report } = await run(restart, "--name", "ada");
    assert.equal(code, 0, JSON.stringify(report.problems));
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  },
);

test("a session that does not stop is reported as blocked, although it still runs", async (t) => {
  const { frontend, ports, run } = world(t);
  await run(start);
  const found = frontend("ada");
  ports.signal = () => {
    throw new Error("not permitted");
  };
  ["C-c", "C-d"].forEach((key) => found.ignored.add(key));
  const { code, report } = await run(restart, "--name", "ada");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].state, "blocked");
  assert.match(report.problems[0].message, /not permitted/);
  assert.ok(found.running);
});

test("start deletes the private files of conversations that no session has", async (t) => {
  const { root, run, state } = world(t);
  state.roles[0]!.sessions[0]!.clearedFrom = [id(8)];
  const frontends = join(root, ".coordination-kit/launch", "session-frontends");
  const instructions = join(root, ".coordination-kit/launch", "startup-instructions");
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

test("restart returns a Codex pane that shows another conversation to the session's own", async (t) => {
  const { frontends, run, state } = world(t);
  await run(start);
  const codex = frontends.find(({ pane }) => pane.harness === "codex" || pane.name === "ada-2")!;
  codex.pane.title = "host | 20000000-0000-4000-8000-00000...";
  const blocked = await run(start);
  assert.match(
    blocked.report.problems[0].message,
    /shows another conversation .* run session restart ada --harness codex\./,
  );
  const { code, report } = await run(restart, "ada", "--harness", "codex");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual([report.sessions[0].state, report.sessions[0].action], ["live", "started"]);
  assert.equal(state.roles[0]!.sessions[1]!.conversation, id(2));
});
