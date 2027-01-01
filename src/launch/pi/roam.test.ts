import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import workspacePackage from "../../../package.json" with { type: "json" };
import { MissingPiRoam } from "../../adapters/pi/roam.ts";
import type { SessionList } from "../coordination.ts";
import { causeText } from "../report.ts";
import { runRestart } from "../sessions/restart.ts";
import { runStart } from "../sessions/start.ts";
import { runStop } from "../sessions/stop.ts";
import { observeStatus } from "../status.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { fakePiRoam } from "../testing/piRoam.ts";
import { codes, workspace } from "../testing/workspace.ts";
import { askPiRoam, piRoam, placePiRoam, startPiRoam } from "./roam.ts";

const readStatus = command(observeStatus);
const start = command(runStart);
const stop = command(runStop);
const restart = command(runRestart);
const ROAM = ["--harness", "pi-roam"];
const PLUGIN_SOURCE = `git:github.com/andornaut/coordination-kit@v${workspacePackage.version}`;
const PLUGIN_SOURCE_PATTERN = PLUGIN_SOURCE.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
    project: "example",
    projectFolder: root,
    folder: join(root, "ada"),
    name: "ada",
  });
  const again = await run(start, ...ROAM);
  assert.deepEqual([again.code, again.report.sessions[0].action], [0, "kept"]);
  assert.deepEqual([frontends.length, sent.length, roam.sessions.size], [0, 1, 1]);
});

test("a start sends its messages once the server connects the session, or after 10 s", async (t) => {
  const { ck, clock, run, state } = world(t);
  const member = () => state.roles[0]!.sessions[0]!;
  const { joinSession } = ck;
  ck.joinSession = async (session) => {
    const isNew = state.roles[0]!.sessions.length === 0;
    const joined = await joinSession(session);
    if (isNew) {
      const { frontend } = member();
      member().frontend = null;
      clock.at(5000, () => (member().frontend = frontend));
    }
    return joined;
  };
  const sentAt: number[] = [];
  state.send = () => void sentAt.push(clock.now());
  await run(start, ...ROAM);
  assert.deepEqual(sentAt, [5000]);

  await run(stop, ...ROAM);
  member().frontend = null;
  const again = clock.now();
  const { report } = await run(start, ...ROAM);
  assert.deepEqual([report.sessions[0].state, clock.now() - again], ["live", 10_000]);
});

test("start brings back a session whose workspace folder was renamed", async (t) => {
  const { roam, root, run } = world(t);
  await run(start, ...ROAM);
  await run(stop, ...ROAM);
  const [session] = roam.sessions.values();
  session!.folder = "/earlier/ada";
  assert.equal((await run(start, ...ROAM)).code, 0);
  assert.deepEqual(session, { name: "ada", folder: join(root, "ada"), state: "idle" });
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

test("the sessions of every project share the workspace's project", async (t) => {
  const { roam, root, run } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }),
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
      ["ada", "example", root, join(root, "ada")],
      ["bob-art", "example", root, bob],
      ["bob-tech", "example", root, bob],
      ["hub", "example", root, root],
    ],
  );
});

test("each start sets the configured model and effort in the project's Session defaults", async (t) => {
  const harnesses = { "pi-roam": { effort: "high", model: "faux-1" } };
  const { roam, root, run } = world(t, { harnesses });
  const sent = () => roam.asked.filter(({ op }) => op === "defaults");
  const expected = {
    op: "defaults",
    project: "example",
    folder: root,
    model: "faux-1",
    thinking: "high",
  };
  await run(start, ...ROAM);
  assert.deepEqual(sent(), [expected]);
  await run(start, ...ROAM);
  assert.deepEqual(sent(), [expected, expected]);

  roam.refusal = "no provider of the server offers the model faux-1";
  const { code, report } = await run(start, ...ROAM);
  assert.deepEqual([code, report.ok, report.sessions[0].action], [0, true, "kept"]);
  assert.deepEqual(codes({ problems: report.warnings }), ["pi-roam-defaults-not-set"]);
  assert.match(report.warnings[0].message, /not set: .* offers the model faux-1$/);
});

test("a restart sets the Session defaults once, a detached one by itself", async (t) => {
  const settings = { harnesses: { "pi-roam": { model: "faux-1" } } };
  const roles = (dir: string) =>
    ["bob/art", "bob/tech"].map((at) => role(at, { cwd: join(dir, "bob") }));
  const { ports, roam, root, run, tmuxCalls } = workspace(t, roles, settings);
  await run(start, ...ROAM);
  const restarted = async (...args: string[]) => {
    roam.asked.length = 0;
    const { code, report } = await run(restart, ...args);
    assert.equal(code, 0, JSON.stringify(report.problems));
    return { report, sent: roam.asked.filter(({ op }) => op === "defaults") };
  };
  const expected = { op: "defaults", project: "example", folder: root, model: "faux-1" };
  assert.deepEqual((await restarted(...ROAM)).sent, [expected]);

  // The session that runs the command: a detached command restarts it and sets the defaults.
  const [conversation] = roam.sessions.keys();
  ports.env = { ...ports.env, PI_ROAM_SESSION_ID: conversation! };
  const own = await restarted("bob/art", ...ROAM);
  assert.deepEqual([own.report.sessions[0].state, own.sent], ["scheduled", []]);
  assert.match(String(tmuxCalls.at(-1)), /session restart bob\/art --harness pi-roam >.* 2>&1$/);
  delete ports.env.PI_ROAM_SESSION_ID;
  // eslint-disable-next-line require-atomic-updates -- the commands run one after another
  roam.refusal = "the folder has no project";
  const detached = await restarted("bob/art", ...ROAM);
  assert.deepEqual(detached.sent, [expected]);
  // The text goes to stderr, which the output file of the detached command holds.
  const warned = `warning: default: Session defaults of example not set: `;
  assert.ok(causeText(detached.report, "hub").err!.startsWith(warned));
});

test("a restart of another harness does not ask the Pi Roam server", async (t) => {
  const { roam, run } = world(t, { harnesses: { "pi-roam": { model: "faux-1" } } });
  await run(start, "--harness", "claude");
  const { code, report } = await run(restart, "ada", "--harness", "claude");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(roam.asked, []);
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

test("a stop without --now cuts no turn that begins at its end, nor closes what the session asked", async (t) => {
  const { clock, roam, run } = world(t);
  await run(start, ...ROAM);
  const [session] = [...roam.sessions.values()];
  session!.asks = true;
  assert.equal((await run(readStatus)).report.sessions[0].waitsForAnswer, true);
  const began = clock.now();
  clock.at(began + 5000, () => (session!.asks = false));
  let turn = 0;
  roam.before = ({ op }) => {
    if (op === "archive" && turn === 0) {
      turn = clock.now();
      session!.state = "working";
      clock.at(turn + 5000, () => (session!.state = "idle"));
    }
  };
  const { code, report } = await run(stop, "--name", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.ok(turn - began >= 5000 && clock.now() - turn >= 5000);
  assert.deepEqual([session!.state, report.sessions[0].interrupted], ["archived", undefined]);
});

test("a server that is down or missing blocks the session", async (t) => {
  const { roam, run } = world(t, { harnesses: { "pi-roam": { server: "games" } } });
  await run(start, ...ROAM);
  const { plugin } = roam;
  roam.plugin = { ...plugin, version: "0.1.0" };
  const { report: outdated } = await run(readStatus);
  assert.deepEqual([outdated.problems, outdated.sessions[0].state], [[], "live"]);
  assert.match(
    outdated.warnings[0].message,
    /games is version 0\.1\.0, older .* plugin install \S+ --yes --pi games$/,
  );
  roam.plugin = {};
  const {
    problems: [other, ...others],
  } = (await run(readStatus)).report;
  assert.deepEqual(others, []);
  assert.match(
    other.message,
    /games is too old for this kit\. Run .* plugin install \S+ --yes --pi games$/,
  );
  roam.plugin = plugin;
  roam.failure = "its socket does not answer: ENOENT";
  const down = await run(readStatus);
  assert.deepEqual(codes(down.report).slice(0, 1), ["pi-roam-unavailable"]);
  assert.match(down.report.problems[0].message, /Pi Roam server games is unavailable: .*ENOENT/);
  assert.match(
    down.report.problems[0].message,
    new RegExp(`lacks .*, run pi-roam plugin install ${PLUGIN_SOURCE_PATTERN} --yes --pi games$`),
  );
  assert.equal((await run(stop, "--name", "ada")).code, 1);
  roam.failure = "missing";
  const missing = (await run(readStatus)).report.problems[0].message;
  assert.match(
    missing,
    /state is unknown\. The pi-roam command is not on the PATH of this process$/,
  );
});

test("a stopped session needs no server to be stopped again", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  await run(stop, ...ROAM);
  roam.failure = "its socket does not answer: ENOENT";
  const { code, report } = await run(stop, ...ROAM);
  assert.deepEqual([code, report.sessions[0].action], [0, "already-stopped"]);
  assert.deepEqual((await run(readStatus)).report.problems, []);
  assert.deepEqual((await run(readStatus)).report.sessions[0].state, "stopped");
});

test("status reports a plugin that does not fit also when every session is stopped", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  await run(stop, ...ROAM);
  roam.plugin = {};
  const { problems, sessions } = (await run(readStatus)).report;
  assert.equal(sessions[0].state, "stopped");
  assert.deepEqual(
    problems.map(({ code, subject }: any) => [code, subject]),
    [["pi-roam-unavailable", "default"]],
  );
  assert.match(problems[0].message, /is too old for this kit\. Run .* plugin install /);
});

test("a start says once what several addresses need of the server", async (t) => {
  const { roam, run } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }),
    role("bob", { cwd: join(dir, "bob") }),
  ]);
  const messages = async (failure: string | undefined) => {
    roam.failure = failure;
    return (await run(start, ...ROAM)).report.problems.map(({ message }: any) => message);
  };
  const none = await messages("its socket does not answer: ENOENT");
  assert.match(none[0], /^no pi-roam session created: .* pi-roam plugin install /);
  assert.deepEqual(none.slice(1), ["the cause is that of ada"]);
  assert.deepEqual(await messages(undefined), []);
  const blocked = await messages("its socket does not answer: ENOENT");
  assert.match(blocked[0], / pi-roam plugin install /);
  assert.deepEqual(blocked.slice(1), ["the cause is that of ada (pi-roam)"]);
});

test("a session that Pi Roam no longer has is not created again", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  roam.sessions.clear();
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.deepEqual((await run(readStatus)).report.lost, ["ada"]);
  assert.match(
    report.problems[0].message,
    /Pi Roam server default has no session .* another server, .*pi-roam\.server\. .* session remove ada/,
  );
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
  prints(`echo '{"data":"/${"d".repeat(90)}"}'`);
  const settings = { "pi-roam": { server: "deep" } } as Parameters<typeof piRoam>[1];
  assert.throws(
    () => piRoam({} as Parameters<typeof piRoam>[0], settings, { op: "list", sessions: [] }),
    /^Error: Pi Roam server deep cannot be reached: .* has 113 bytes .* shorter server name or data folder$/,
  );
});

test("a joined session gets its project's folder and defaults, or a warning that names them", () => {
  const { piRoam, roam } = fakePiRoam();
  const session = "10000000-0000-4000-8000-000000000001";
  const ada = role("ada", { cwd: "/w/ada" });
  const place = (settings: object) =>
    placePiRoam(
      { piRoam },
      { harnesses: { "pi-roam": settings } },
      {
        folder: "/w/ada",
        session,
        sessionList: () => ({ root: "/w", roles: { ada } }) as unknown as SessionList,
      },
    );
  const mine = { name: "mine", folder: "/scratch", state: "idle" };
  roam.sessions.set(session, mine);
  assert.equal(place({ server: "games" }), undefined);
  assert.equal(roam.sessions.get(session)!.folder, "/w/ada");
  assert.deepEqual(
    roam.asked.map(({ op }) => op),
    ["move"],
  );
  assert.equal(place({ effort: "high" }), undefined);
  assert.deepEqual(roam.asked.at(-1), {
    op: "defaults",
    project: "w",
    folder: "/w",
    thinking: "high",
  });
  roam.refusal = "no default model";
  assert.match(place({ effort: "high" })!, /^Session defaults of w not set: .* no default model$/);
  roam.sessions.clear();
  assert.match(
    place({ server: "games" })!,
    /^The session may get no wakes: .*games refused move: .* to \/w\/ada$/,
  );
});

test("only the first of several sessions says what to do about their server", async (t) => {
  const { roam, run } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }),
    role("bob", { cwd: join(dir, "bob") }),
  ]);
  await run(start, ...ROAM);
  roam.failure = "its socket does not answer: ENOENT";
  const { report } = await run(readStatus);
  const messages = report.problems.map(({ message }: { message: string }) => message);
  assert.equal(messages.filter((message: string) => message.includes("plugin install")).length, 1);
  assert.match(messages[1], /state is unknown\. The cause is that of ada \(pi-roam\)$/);
});
