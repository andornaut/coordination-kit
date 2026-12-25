import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import { askPiRoam, MissingPiRoam, startPiRoam } from "./pi-roam.ts";
import { runStart } from "./start.ts";
import { runStatus } from "./status.ts";
import { runStop } from "./stop.ts";
import { command } from "./testing/command.ts";
import { callsOf, crew } from "./testing/coordination-kit.ts";
import { codes, workspace } from "./testing/workspace.ts";

const readStatus = command(runStatus, "status");
const start = command(runStart, "start");
const stop = command(runStop, "stop");
const ROAM = ["--harness", "pi-roam"];

const world = (t: TestContext, settings = {}) =>
  workspace(t, (dir) => [crew("ada", { cwd: join(dir, "ada") })], settings);

test("start creates a Pi Roam session without tmux, and keeps it", async (t) => {
  const { clients, roam, root, run, sent, state } = world(t);
  const first = await run(start, ...ROAM);
  assert.equal(first.code, 0, JSON.stringify(first.report.problems));
  const [{ action, created, name, state: shown }] = first.report.sessions;
  assert.deepEqual([name, shown, action, created], ["ada", "live", "started", true]);
  const [[conversation, session]] = [...roam.sessions] as [[string, object]];
  assert.deepEqual(session, { name: "ada", folder: join(root, "ada"), state: "idle" });
  assert.equal(state.crews[0]!.sessions[0]!.conversation, conversation);
  assert.deepEqual(roam.asked[0], {
    op: "create",
    project: "ada",
    projectFolder: join(root, "ada"),
    folder: join(root, "ada"),
    name: "ada",
  });
  const again = await run(start, ...ROAM);
  assert.deepEqual([again.code, again.report.sessions[0].action], [0, "kept"]);
  assert.deepEqual([clients.length, sent.length, roam.sessions.size], [0, 1, 1]);
  // A second session gets its own name once it has joined.
  await run(start, "ada", ...ROAM, "--count", "2");
  assert.deepEqual(
    [...roam.sessions.values()].map((entry) => entry.name),
    ["ada", "ada-2"],
  );
});

test("the server does not inherit the identity of the session that starts it", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "workspace-kit-roam-"));
  t.onTestFinished(() => rmSync(bin, { recursive: true }));
  writeFileSync(join(bin, "pi-roam"), `#!/bin/sh\nenv >'${join(bin, "env")}'\n`, { mode: 0o755 });
  const PATH = `${bin}:${process.env.PATH}`;
  startPiRoam("default", { PATH, CLAUDE_CODE_SESSION_ID: "caller", KEPT: "yes" });
  const seen = readFileSync(join(bin, "env"), "utf8");
  assert.match(seen, /^KEPT=yes$/m);
  assert.doesNotMatch(seen, /CLAUDE_CODE_SESSION_ID/);
});

test("the sessions of single-crew apps share the workspace's project", async (t) => {
  const { roam, root, run } = workspace(t, (dir) => [
    crew("ada", { cwd: join(dir, "ada"), codexNativeCwd: dir }),
    crew("bob/art", { cwd: join(dir, "bob") }),
    crew("bob/tech", { cwd: join(dir, "bob") }),
    crew("hub", { cwd: dir }),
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
  const stopped = await run(stop, "--session", "ada");
  assert.equal(stopped.code, 0, JSON.stringify(stopped.report.problems));
  assert.ok(clock.now() - began >= 5000);
  assert.deepEqual(stopped.report.sessions, [
    { name: "ada", crew: "ada", harness: "pi-roam", state: "stopped", endedBy: "archive" },
  ]);
  assert.equal(session!.state, "archived");
  assert.equal((await run(stop, "--session", "ada")).report.sessions[0].action, "already-stopped");

  session!.name = "renamed by the user";
  const restored = await run(start, ...ROAM);
  assert.deepEqual(
    [restored.code, restored.report.sessions[0].action, restored.report.sessions[0].created],
    [0, "started", false],
  );
  assert.deepEqual([session!.state, session!.name, roam.sessions.size], ["idle", "ada", 1]);
  assert.ok(sent.length >= 1);

  session!.state = "working";
  const now = await run(stop, "--session", "ada", "--now");
  assert.equal(now.report.sessions[0].interrupted, true);
});

test("a server that is down, serves another workspace or lost the session blocks it", async (t) => {
  const { ck, roam, run } = world(t, { harnesses: { "pi-roam": { server: "games" } } });
  await run(start, ...ROAM);
  roam.failure = "its socket does not answer: ENOENT";
  const down = await run(readStatus);
  assert.deepEqual(codes(down.report).slice(0, 1), ["pi-roam-unavailable"]);
  assert.match(down.report.problems[0].message, /Pi Roam server games is unavailable: .*ENOENT/);
  assert.match(
    down.report.problems[0].message,
    /pi-roam plugin install '\/kit\/pi-roam' --pi games$/,
  );
  assert.equal((await run(stop, "--session", "ada")).code, 1);
  roam.failure = "missing";
  const missing = (await run(readStatus)).report.problems[0].message;
  assert.match(
    missing,
    /state is unknown\. The pi-roam command is not on the PATH of this process$/,
  );

  roam.failure = undefined;
  roam.root = "/other";
  const joins = callsOf(ck, "crew join").length;
  const other = await run(start, "ada", ...ROAM, "--count", "2");
  assert.deepEqual(codes(other.report), ["session-not-created", "session-blocked"]);
  assert.match(other.report.problems[0].message, /serves the workspace \/other/);
  assert.equal(callsOf(ck, "crew join").length, joins);
});

test("a session that Pi Roam no longer has is not created again", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  roam.sessions.clear();
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.match(report.problems[0].message, /Pi Roam has no session .* crew leave ada/);
  assert.equal(roam.sessions.size, 0);
});

test("a state that Pi Roam reports and Workspace Kit does not know blocks the session", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  [...roam.sessions.values()][0]!.state = "starting";
  const { report } = await run(readStatus);
  assert.deepEqual(codes(report).slice(0, 1), ["pi-roam-unavailable"]);
  assert.match(report.problems[0].message, /does not know: starting$/);
  assert.doesNotMatch(report.problems[0].message, /crew leave/);
});

test("a created session that cannot join its crew is archived", async (t) => {
  const { ports, roam, run } = world(t);
  const { ck } = ports;
  ports.ck = (root, args, env) =>
    args[1] === "join" ? { status: 1, stderr: "refused" } : ck!(root, args, env);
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
