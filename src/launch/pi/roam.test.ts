import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { test, type TestContext, vi } from "vitest";

import type { SessionList } from "../coordination.ts";
import { causeText } from "../report.ts";
import { runRestart } from "../sessions/restart.ts";
import { runStart, startSessions } from "../sessions/start.ts";
import { runStop } from "../sessions/stop.ts";
import { withWorkspaceLifecycle } from "../sessions/workspaceLifecycle.ts";
import { observeStatus } from "../status.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { fakePiRoam, type FakePiRoamOptions } from "../testing/piRoam.ts";
import { codes, workspace } from "../testing/workspace.ts";
import type { Ports, StartRequest } from "../types.ts";
import { workspaceLayout } from "../workspace.ts";
import { readWorkspaceSettings } from "../workspaceSettings.ts";
import { askPiRoam, MissingPiRoam, placePiRoam, startPiRoam } from "./roam.ts";

const readStatus = command(observeStatus);
const start = command(runStart);
const stop = command(runStop);
const restart = command(runRestart);
const ROAM = ["--harness", "pi-roam"];

const world = (t: TestContext, settings = {}) =>
  workspace(t, (dir) => [role("ada", { cwd: join(dir, "ada") })], settings);

/** A world whose Pi Roam fake has OPTIONS. */
const roamWorld = (t: TestContext, options: FakePiRoamOptions = {}) => {
  const result = world(t);
  const fake = fakePiRoam(options);
  result.ports.piRoam = fake.piRoam;
  return { ...result, ...fake };
};

/** Alter a create reply after the wire fake, for direct-port-only malformed cases. */
const directPortWorld = (
  t: TestContext,
  change: (reply: Record<string, unknown>) => Record<string, unknown>,
) => {
  const result = roamWorld(t);
  const ask = result.ports.piRoam!;
  result.ports.piRoam = (server, request) => {
    const reply = ask(server, request) as Record<string, unknown>;
    return request.op === "create" ? change(reply) : reply;
  };
  return result;
};

/** Alter list rows after the wire fake, for direct-port-only cases. */
const alterList = (
  ports: Ports,
  change: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
): void => {
  const ask = ports.piRoam!;
  ports.piRoam = (server, request) => {
    const reply = ask(server, request) as { sessions?: Record<string, unknown>[] };
    if (request.op === "list" && reply.sessions !== undefined) {
      return { ...reply, sessions: change(reply.sessions) };
    }
    return reply;
  };
};

type Roam = ReturnType<typeof fakePiRoam>["roam"];

const operations = (roam: Roam) =>
  roam.asked
    .filter(({ op }) => op === "create" || op === "enable" || op === "archive")
    .map(({ op }) => op);

function assertManualRecovery(report: { problems: { message: string }[] }, original: string): void {
  const message = report.problems.map((problem) => problem.message).join("\n");
  for (const expected of [
    original,
    "Automatic later retry is intentionally not attempted",
    "Permanently remove",
    "coordination-kit session remove ada --harness pi-roam",
    "coordination-kit session start ada --harness pi-roam",
  ]) {
    assert.ok(message.includes(expected), message);
  }
}

function assertRecoveryGuidance(
  report: { problems: { message: string }[] },
  original: string,
): void {
  const message = report.problems
    .map((problem) => problem.message)
    .join("\n")
    .toLowerCase();
  for (const expected of [original, "permanently remove", "session remove", "recreate"]) {
    assert.ok(message.includes(expected.toLowerCase()), message);
  }
}

function assertWireBlocked(
  outcome: { code: number; report: { problems: { code: string; message: string }[] } },
  roam: Roam,
  asked: number,
): void {
  assert.equal(outcome.code, 1);
  assert.deepEqual(codes(outcome.report).slice(0, 1), ["pi-roam-unavailable"]);
  assert.deepEqual(
    roam.asked.slice(asked).filter(({ op }) => op !== "list"),
    [],
  );
  const message = outcome.report.problems.map((problem) => problem.message).join("\n");
  assert.doesNotMatch(message, /Permanently remove|coordination-kit session start ada/);
}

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
    project: basename(root),
    projectFolder: root,
    folder: join(root, "ada"),
    name: "ada",
    workspaceRoot: root,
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
  startPiRoam("default", {
    PATH,
    CLAUDE_CODE_SESSION_ID: "caller",
    COORDINATION_KIT_ROOT: join(bin, "ambient-root"),
    KEPT: "yes",
  });
  const seen = readFileSync(join(bin, "env"), "utf8");
  assert.match(seen, /^KEPT=yes$/m);
  assert.doesNotMatch(seen, /CLAUDE_CODE_SESSION_ID/);
  assert.doesNotMatch(seen, /COORDINATION_KIT_ROOT/);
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
      asked.op === "create"
        ? [[asked.name, asked.project, asked.projectFolder, asked.folder, asked.workspaceRoot]]
        : [],
    ),
    [
      ["ada", "hub", root, join(root, "ada"), root],
      ["bob-art", "hub", root, bob, root],
      ["bob-tech", "hub", root, bob, root],
      ["hub", "hub", root, root, root],
    ],
  );
});

test("each start sets the configured model and effort in the project's Session defaults", async (t) => {
  const harnesses = { "pi-roam": { effort: "high", model: "faux-1" } };
  const { roam, root, run } = world(t, { harnesses });
  const sent = () => roam.asked.filter(({ op }) => op === "defaults");
  const expected = {
    op: "defaults",
    project: basename(root),
    folder: root,
    model: "faux-1",
    thinking: "high",
  };
  await run(start, ...ROAM);
  assert.deepEqual(sent(), [expected]);
  await run(start, ...ROAM);
  assert.deepEqual(sent(), [expected, expected]);

  for (const [refusal, message] of [
    [
      "unknown op defaults",
      /older than this version.* plugin off (\S+) --pi default and .* plugin on \1 --pi default$/,
    ],
    ["no provider of the server offers the model faux-1", /not set: .* offers the model faux-1$/],
  ] as const) {
    roam.refusal = refusal;
    // eslint-disable-next-line no-await-in-loop -- each start uses the refusal set before it
    const { code, report } = await run(start, ...ROAM);
    assert.deepEqual([code, report.ok, report.sessions[0].action], [0, true, "kept"]);
    assert.deepEqual(codes({ problems: report.warnings }), ["pi-roam-defaults-not-set"]);
    assert.match(report.warnings[0].message, message);
  }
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
  const expected = { op: "defaults", project: basename(root), folder: root, model: "faux-1" };
  assert.deepEqual((await restarted(...ROAM)).sent, [expected]);

  // The session that runs the command: a detached command restarts it and sets the defaults.
  const [conversation] = roam.sessions.keys();
  ports.env = { ...ports.env, PI_ROAM_SESSION_ID: conversation! };
  const own = await restarted("bob/art", ...ROAM);
  assert.deepEqual([own.report.sessions[0].state, own.sent], ["scheduled", []]);
  assert.match(String(tmuxCalls.at(-1)), /session restart bob\/art --harness pi-roam >.* 2>&1$/);
  delete ports.env.PI_ROAM_SESSION_ID;
  // eslint-disable-next-line require-atomic-updates -- the commands run one after another
  roam.refusal = "unknown op defaults";
  const detached = await restarted("bob/art", ...ROAM);
  assert.deepEqual(detached.sent, [expected]);
  // The text goes to stderr, which the output file of the detached command holds.
  assert.match(causeText(detached.report).err!, /^warning: default: Session defaults not set: /);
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

test("a later launch of an unknown session neither creates nor enables it", async (t) => {
  const { roam, run } = world(t);
  await run(start, ...ROAM);
  roam.sessions.clear();
  const asked = roam.asked.length;
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.match(report.problems[0].message, /Pi Roam has no session .* session remove ada/);
  assert.equal(roam.sessions.size, 0);
  assert.deepEqual(
    roam.asked.slice(asked).filter(({ op }) => op === "create" || op === "enable"),
    [],
  );
});

test("direct-port only: invalid and missing row states block without launch", async (t) => {
  const changes = [
    (row: Record<string, unknown>) => ({ ...row, state: undefined }),
    (row: Record<string, unknown>) => {
      const copy = { ...row };
      delete copy.state;
      return copy;
    },
    (row: Record<string, unknown>) => ({ ...row, state: "starting" }),
  ];
  for (const change of changes) {
    const { ports, roam, run } = world(t);
    // eslint-disable-next-line no-await-in-loop
    await run(start, ...ROAM);
    alterList(ports, (rows) => rows.map(change));
    const asked = roam.asked.length;
    // eslint-disable-next-line no-await-in-loop
    const outcome = await run(start, ...ROAM);
    assertWireBlocked(outcome, roam, asked);
  }
});

test("direct-port only: invalid row session IDs block without launch", async (t) => {
  const { ports, roam, run } = world(t);
  await run(start, ...ROAM);
  alterList(ports, (rows) => rows.map((row) => ({ ...row, session: "not-a-uuid" })));
  const asked = roam.asked.length;
  const outcome = await run(start, ...ROAM);
  assertWireBlocked(outcome, roam, asked);
});

test("direct-port only: duplicate idle and archived rows block without launch", async (t) => {
  const { ports, roam, run } = world(t);
  await run(start, ...ROAM);
  alterList(ports, (rows) => [rows[0]!, { ...rows[0]!, state: "archived" }]);
  const asked = roam.asked.length;
  const outcome = await run(start, ...ROAM);
  assertWireBlocked(outcome, roam, asked);
});

test("direct-port only: an empty list reply blocks without launch", async (t) => {
  const { ports, roam, run } = world(t);
  await run(start, ...ROAM);
  alterList(ports, () => []);
  const asked = roam.asked.length;
  const outcome = await run(start, ...ROAM);
  assertWireBlocked(outcome, roam, asked);
});

test("direct-port only: a partial list reply blocks every session without launch", async (t) => {
  const { ports, roam, run } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }),
    role("bob", { cwd: join(dir, "bob") }),
  ]);
  const started = await run(start, ...ROAM);
  assert.equal(started.code, 0, JSON.stringify(started.report));
  assert.equal(roam.sessions.size, 2);
  alterList(ports, (rows) => rows.slice(0, 1));
  const asked = roam.asked.length;
  const outcome = await run(readStatus);
  assertWireBlocked(outcome, roam, asked);
  assert.deepEqual(codes(outcome.report), ["pi-roam-unavailable", "pi-roam-unavailable"]);
  const message = outcome.report.problems
    .map((problem: { message: string }) => problem.message)
    .join("\n");
  assert.doesNotMatch(message, /Pi Roam has no session/);
});

test("deferred create joins once, enables, then launches with the first Work", async (t) => {
  const { ck, ports, roam, root, sent, state } = roamWorld(t);
  state.work = {
    ada: {
      items: ["ada:ada-0001"],
      lost: [{ item: "ada:ada-0002", session: "ada-9" }],
    },
  };
  const events: string[] = [];
  const ask = ports.piRoam!;
  ports.piRoam = (server, request) => {
    if (request.op === "create" || request.op === "enable") {
      events.push(request.op);
    }
    if (request.op === "list" && events.at(-1) === "enable") {
      events.push("launch");
    }
    return ask(server, request);
  };
  const join = ck.joinSession;
  ck.joinSession = async (request) => {
    events.push("join");
    return join(request);
  };
  // Public reports omit work; inspect the internal result to verify the first join's instructions.
  const request = {
    addresses: [],
    harness: "pi-roam",
    names: [],
    root,
    trust: [],
  } satisfies StartRequest;
  const report = await withWorkspaceLifecycle(workspaceLayout(request), () =>
    startSessions(ports, readWorkspaceSettings(root), request),
  );
  assert.deepEqual(report.problems, []);
  assert.deepEqual(events, ["create", "join", "enable", "launch"]);
  assert.equal(ck.calls.filter(({ name }) => name === "joinSession").length, 1);
  const started = report.sessions[0]!;
  assert.equal(started.action, "created");
  assert.equal(started.created, true);
  assert.deepEqual(started.work, {
    name: "ada",
    items: ["ada:ada-0001"],
    lost: [{ item: "ada:ada-0002", session: "ada-9" }],
  });
  assert.match(sent[0]!.body, /Taken from you since your last start: ada:ada-0002 by ada-9\./);
  const create = roam.asked.find(({ op }) => op === "create");
  assert.ok(create && create.op === "create");
  assert.equal(create.workspaceRoot, root);
  const [conversation, session] = [...roam.sessions][0]!;
  assert.equal(session.state, "idle");
  assert.equal(roam.pending.size, 0);
  assert.equal(state.roles[0]!.sessions[0]!.conversation, conversation);
  assert.deepEqual(
    roam.asked.find(({ op }) => op === "enable"),
    {
      op: "enable",
      session: conversation,
    },
  );
});

test("absent and false deferred replies are refused with manual guidance", async (t) => {
  for (const options of [{ legacy: true }, { deferred: false }] satisfies FakePiRoamOptions[]) {
    const { ck, roam, run } = roamWorld(t, options);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(start, ...ROAM);
    assert.equal(code, 1, JSON.stringify(report));
    assert.deepEqual(codes(report), ["session-not-created"]);
    assertManualRecovery(report, "deferred");
    assert.equal(ck.calls.filter(({ name }) => name === "joinSession").length, 0);
    assert.deepEqual(operations(roam), ["create"]);
    assert.equal(roam.creations, 1);
  }
});

test("malformed wire deferred replies are refused with manual guidance", async (t) => {
  for (const deferred of ["yes", 1, null, {}]) {
    const { ck, roam, run } = roamWorld(t, { deferred });
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(start, ...ROAM);
    assert.equal(code, 1, JSON.stringify(report));
    assert.deepEqual(codes(report), ["session-not-created"]);
    assertManualRecovery(report, "deferred");
    assert.equal(ck.calls.filter(({ name }) => name === "joinSession").length, 0);
    assert.deepEqual(operations(roam), ["create"]);
    assert.equal(roam.pending.size, 1);
  }
});

test("direct-port only: a present undefined deferred field is refused", async (t) => {
  const { ck, roam, run } = directPortWorld(t, (reply) => ({ ...reply, deferred: undefined }));
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["session-not-created"]);
  assertManualRecovery(report, "deferred");
  assert.equal(ck.calls.filter(({ name }) => name === "joinSession").length, 0);
  assert.deepEqual(operations(roam), ["create"]);
});

test("direct-port only: invalid create session IDs are refused", async (t) => {
  for (const sessionId of [undefined, null, "not-a-uuid", 42]) {
    const { ck, roam, run } = directPortWorld(t, (reply) => ({ ...reply, session: sessionId }));
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(start, ...ROAM);
    assert.equal(code, 1, JSON.stringify(report));
    assert.deepEqual(codes(report), ["session-not-created"]);
    assertManualRecovery(report, "conversation ID");
    assert.equal(ck.calls.filter(({ name }) => name === "joinSession").length, 0);
    assert.deepEqual(operations(roam), ["create"]);
  }
});

test("a create failure includes manual recovery", async (t) => {
  const { ck, roam, run } = roamWorld(t);
  roam.failure = "create refused";
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["session-not-created"]);
  assertManualRecovery(report, "create refused");
  assert.equal(roam.creations, 0);
  assert.equal(ck.calls.filter(({ name }) => name === "joinSession").length, 0);
  assert.deepEqual(operations(roam), ["create"]);
});

test("a deferred session with an uncertain join stays pending for manual recovery", async (t) => {
  const { ck, roam, run, state } = world(t);
  const join = ck.joinSession;
  ck.joinSession = async (request) => {
    await join(request);
    throw new Error("refused");
  };
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["session-not-created"]);
  assertManualRecovery(report, "refused");
  assert.equal(roam.pending.size, 1);
  assert.deepEqual(
    [...roam.sessions.values()].map((entry) => entry.state),
    ["idle"],
  );
  assert.equal(state.roles[0]!.sessions.length, 1);
  assert.deepEqual(operations(roam), ["create"]);
  const asked = roam.asked.length;
  const later = await run(start, ...ROAM);
  assert.equal(later.code, 1);
  assert.deepEqual(codes(later.report).slice(0, 1), ["pi-roam-unavailable"]);
  assertRecoveryGuidance(later.report, "pending");
  assert.deepEqual(
    roam.asked
      .slice(asked)
      .filter(({ op }) => op === "create" || op === "enable" || op === "archive"),
    [],
  );
});

async function enableFailure(
  t: TestContext,
  options: FakePiRoamOptions,
  original: string,
): Promise<void> {
  const { roam, run } = roamWorld(t, options);
  const { code, report } = await run(start, ...ROAM);
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["session-not-created"]);
  assertManualRecovery(report, original);
  assert.equal(roam.pending.size, 1);
  assert.deepEqual(
    [...roam.sessions.values()].map(({ state }) => state),
    ["idle"],
  );
  assert.deepEqual(operations(roam), ["create", "enable"]);
  const asked = roam.asked.length;
  const later = await run(start, ...ROAM);
  assert.equal(later.code, 1);
  assert.deepEqual(codes(later.report).slice(0, 1), ["pi-roam-unavailable"]);
  assertRecoveryGuidance(later.report, "pending");
  assert.deepEqual(
    roam.asked
      .slice(asked)
      .filter(({ op }) => op === "create" || op === "enable" || op === "archive"),
    [],
  );
}

test("unknown op enable is not reclassified as legacy", (t) =>
  enableFailure(t, { enableRefusal: "unknown op enable" }, "unknown op enable"));

test("an arbitrary enable error preserves manual recovery", (t) =>
  enableFailure(t, { enableFailure: "arbitrary refusal" }, "arbitrary refusal"));

test("duplicate refusal prevents another actual session on a second start", async (t) => {
  const { ck, roam, run } = world(t);
  ck.joinSession = async () => {
    throw new Error("pre-membership refusal");
  };
  const first = await run(start, ...ROAM);
  assert.equal(first.code, 1);
  assertManualRecovery(first.report, "pre-membership refusal");
  const second = await run(start, ...ROAM);
  assert.equal(second.code, 1);
  assertManualRecovery(second.report, "duplicate");
  assert.equal(roam.creations, 1);
  assert.equal(roam.sessions.size, 1);
  assert.equal(roam.pending.size, 1);
  assert.equal(roam.asked.filter(({ op }) => op === "create").length, 2);
  assert.deepEqual(operations(roam), ["create", "create"]);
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

test("a joined session allows same-root moves and refuses cross-root moves", () => {
  const { piRoam, roam } = fakePiRoam({
    rootOf: (folder) => (folder === "/w" || folder.startsWith("/w/") ? "/w" : "/other"),
  });
  const session = "10000000-0000-4000-8000-000000000001";
  const ada = role("ada", { cwd: "/w/ada" });
  const place = (folder: string, settings: object = { server: "games" }) =>
    placePiRoam(
      { piRoam },
      { root: "/w" },
      { harnesses: { "pi-roam": settings } },
      {
        folder,
        session,
        sessionList: () => ({ root: "/w", roles: { ada } }) as unknown as SessionList,
      },
    );
  roam.sessions.set(session, { name: "mine", folder: "/w/scratch", state: "idle" });
  const unconfirmed = piRoam("default", { op: "list", sessions: [session] }) as { ok: boolean };
  assert.equal(unconfirmed.ok, false);
  assert.match(place("/w/ada")!, /Coordination Kit root metadata/);
  assert.match(place("/w/ada")!, /Permanently remove/);
  roam.origins.set(session, { root: "/w", project: "ada" });
  roam.metadata.set(session, { model: null, workspaceRoot: "/w" });
  assert.equal(place("/w/ada"), undefined);
  assert.equal(roam.sessions.get(session)!.folder, "/w/ada");
  const cross = place("/other/ada")!;
  assert.match(cross, /cross-root move refused/);
  assert.match(cross, /Permanently remove/);
  assert.match(cross, /session remove/);
  assert.match(cross, /recreate/);
  assert.equal(roam.sessions.get(session)!.folder, "/w/ada");
  assert.equal(place("/w/ada", { effort: "high" }), undefined);
  assert.deepEqual(roam.asked.at(-1), {
    op: "defaults",
    project: "w",
    folder: "/w",
    thinking: "high",
  });
  roam.refusal = "no default model";
  assert.match(
    place("/w/ada", { effort: "high" })!,
    /^Session defaults not set: .* no default model$/,
  );
  roam.sessions.clear();
  assert.match(place("/w/ada")!, /^The session may get no wakes: .*games refused move:/);
});
