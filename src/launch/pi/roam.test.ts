import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import { runStart } from "../sessions/start.ts";
import { runStop } from "../sessions/stop.ts";
import { observeStatus } from "../status.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { fakePiRoam } from "../testing/piRoam.ts";
import { codes, workspace } from "../testing/workspace.ts";
import { askPiRoam, MissingPiRoam, placePiRoam, startPiRoam } from "./roam.ts";

const readStatus = command(observeStatus);
const start = command(runStart);
const stop = command(runStop);
const ROAM = ["--harness", "pi-roam"];

const world = (t: TestContext, settings = {}) =>
  workspace(t, (dir) => [role("ada", { cwd: join(dir, "ada") })], settings);

test("start creates a Pi Roam session without tmux, and keeps it", async (t) => {
  const { frontends, roam, root, run, sent, state } = world(t);
  const first = await run(start, ...ROAM);
  assert.equal(first.code, 0, JSON.stringify(first.report.problems));
  const [{ action, name, state: shown }] = first.report.sessions;
  assert.deepEqual([name, shown, action], ["ada", "live", "created"]);
  const [[conversation, session]] = [...roam.sessions] as [[string, object]];
  assert.deepEqual(session, { name: "ada", folder: join(root, "ada"), state: "idle" });
  assert.equal(state.roles[0]!.sessions[0]!.conversation, conversation);
  assert.deepEqual(roam.asked[0], {
    op: "create",
    project: "ada",
    projectFolder: join(root, "ada"),
    folder: join(root, "ada"),
    name: "ada",
  });
  const again = await run(start, ...ROAM);
  assert.deepEqual([again.code, again.report.sessions[0].action], [0, "kept"]);
  assert.deepEqual([frontends.length, sent.length, roam.sessions.size], [0, 1, 1]);
});

test("the server does not inherit the identity of the session that starts it", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "pi-roam-server-"));
  t.onTestFinished(() => rmSync(bin, { recursive: true }));
  writeFileSync(join(bin, "pi-roam"), `#!/bin/sh\nenv >'${join(bin, "env")}'\n`, { mode: 0o755 });
  const PATH = `${bin}:${process.env.PATH}`;
  startPiRoam("default", { PATH, CLAUDE_CODE_SESSION_ID: "caller", KEPT: "yes" });
  const seen = readFileSync(join(bin, "env"), "utf8");
  assert.match(seen, /^KEPT=yes$/m);
  assert.doesNotMatch(seen, /CLAUDE_CODE_SESSION_ID/);
});

test("the sessions of single-role projects share the workspace's project", async (t) => {
  const { roam, root, run } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada"), codexNativeCwd: dir }),
    role("bob/art", { cwd: join(dir, "bob") }),
    role("bob/tech", { cwd: join(dir, "bob") }),
    role("hub", { cwd: dir }),
  ]);
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 0, JSON.stringify(report.problems));
  const bob = join(root, "bob");
  assert.deepEqual(
    roam.asked.flatMap((asked) =>
      asked.op === "create" ? [[asked.name, asked.project, asked.projectFolder, asked.folder]] : [],
    ),
    [
      ["ada", "hub", root, join(root, "ada")],
      ["bob-art", "bob", bob, bob],
      ["bob-tech", "bob", bob, bob],
      ["hub", "hub", root, root],
    ],
  );
});

test("stop waits for the turn, archives the session, and start restores it", async (t) => {
  const { clock, roam, run, sent } = world(t);
  await run(start, ...ROAM);
  const [session] = [...roam.sessions.values()];
  session!.state = "working";
  const began = clock.now();
  clock.at(began + 5000, () => (session!.state = "idle"));
  const stopped = await run(stop, "--name", "ada");
  assert.equal(stopped.code, 0, JSON.stringify(stopped.report.problems));
  assert.ok(clock.now() - began >= 5000);
  assert.deepEqual(stopped.report.sessions, [
    { name: "ada", address: "ada", harness: "pi-roam", state: "stopped", endedBy: "archive" },
  ]);
  assert.equal(session!.state, "archived");
  assert.equal((await run(stop, "--name", "ada")).report.sessions[0].action, "already-stopped");

  session!.name = "renamed by the user";
  const restored = await run(start, ...ROAM);
  assert.deepEqual([restored.code, restored.report.sessions[0].action], [0, "started"]);
  assert.deepEqual([session!.state, session!.name, roam.sessions.size], ["idle", "ada", 1]);
  assert.ok(sent.length >= 1);

  session!.state = "working";
  const now = await run(stop, "--name", "ada", "--now");
  assert.equal(now.report.sessions[0].interrupted, true);
});

test("a server that is down or missing blocks the session", async (t) => {
  const { roam, run } = world(t, { harnesses: { "pi-roam": { server: "games" } } });
  await run(start, ...ROAM);
  roam.failure = "its socket does not answer: ENOENT";
  const down = await run(readStatus);
  assert.deepEqual(codes(down.report).slice(0, 1), ["pi-roam-unavailable"]);
  assert.match(down.report.problems[0].message, /Pi Roam server games is unavailable: .*ENOENT/);
  assert.match(
    down.report.problems[0].message,
    /pi-roam plugin install "\$\(node \S+ --root \S+ harness extension pi-roam\)" --pi games$/,
  );
  assert.equal((await run(stop, "--name", "ada")).code, 1);
  roam.failure = "missing";
  const missing = (await run(readStatus)).report.problems[0].message;
  assert.match(
    missing,
    /state is unknown\. The pi-roam command is not on the PATH of this process$/,
  );
});

test("a session that Pi Roam no longer has is not created again", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  roam.sessions.clear();
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.match(report.problems[0].message, /Pi Roam has no session .* session remove ada/);
  assert.equal(roam.sessions.size, 0);
});

test("a state that Pi Roam reports and the kit does not know blocks the session", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  [...roam.sessions.values()][0]!.state = "starting";
  const { report } = await run(readStatus);
  assert.deepEqual(codes(report).slice(0, 1), ["pi-roam-unavailable"]);
  assert.match(report.problems[0].message, /does not know: starting$/);
  assert.doesNotMatch(report.problems[0].message, /session remove/);
});

test("a created session that cannot join its role is archived", async (t) => {
  const { ck, roam, run } = world(t);
  ck.joinSession = async () => {
    throw new Error("refused");
  };
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["session-not-created"]);
  assert.deepEqual(
    [...roam.sessions.values()].map((entry) => entry.state),
    ["archived"],
  );
});

test("a pi-roam command that is missing, fails or names no data folder says which", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "pi-roam-bin-"));
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true });
  });
  vi.stubEnv("PATH", bin);
  // Each server name is asked for its paths once.
  const ask = (server: string) => () => askPiRoam(server, { op: "list", sessions: [] });
  const prints = (script: string) =>
    writeFileSync(join(bin, "pi-roam"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  assert.throws(ask("absent"), MissingPiRoam);
  prints("echo refused >&2; exit 2");
  assert.throws(ask("failing"), /^Error: pi-roam paths failed: refused$/);
  for (const output of ["text", "{}", '{"data":""}']) {
    prints(`echo '${output}'`);
    assert.throws(ask("vague"), /^Error: pi-roam paths printed no data folder$/, output);
  }
  prints(`echo '{"data":"${bin}"}'`);
  assert.throws(ask("down"), /^Error: its socket does not answer: ENOENT$/);
});

test("a joined session gets its project's folder, or a warning that names it", () => {
  const { piRoam, roam } = fakePiRoam();
  const session = "10000000-0000-4000-8000-000000000001";
  const settings = { harnesses: { "pi-roam": { server: "games" } } };
  const place = () =>
    placePiRoam({ piRoam }, { root: "/w" }, settings, { folder: "/w/ada", session });
  roam.sessions.set(session, { name: "mine", folder: "/scratch", state: "idle" });
  assert.equal(place(), undefined);
  assert.equal(roam.sessions.get(session)!.folder, "/w/ada");
  roam.sessions.clear();
  assert.match(place()!, /^The session may get no wakes: .*games refused move: .* to \/w\/ada$/);
});
