// Exercise the hook wire through an actual Linux ancestor and compiled CLI, with synthetic Vibe
// hook IDs. This fixture uses no native model or transcript.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { workspaces } from "../lib/cases.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

const FIRST = "00000000-0000-4000-8000-0000000000e1";
const SECOND = "00000000-0000-4000-8000-0000000000e2";
const THIRD = "00000000-0000-4000-8000-0000000000e3";

const fixture = String.raw`
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [cli, root, cwd, role, first, second, third, mode, childScript] = process.argv.slice(1);
process.title = "vibe-rs";
const markerPath = path.join(root, ".coordination-kit", "mistral-sessions", process.pid + ".json");
const marker = () => fs.existsSync(markerPath) ? JSON.parse(fs.readFileSync(markerPath, "utf8")) : null;
const run = (args, input, shell = false, where = cwd) => {
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, ...(shell ? { VIBE_SESSION: "1" } : {}) };
  const result = spawnSync(process.execPath, [cli, "--root", root, ...args], { cwd: where, env, input: input ? JSON.stringify(input) : undefined, encoding: "utf8" });
  return { code: result.status, err: result.stderr, json: result.stdout ? JSON.parse(result.stdout) : null };
};
const start = (id, source, nativeCwd = cwd, address = role, replace = false) => run(["role", "join", address, "--mistral-hook", ...(replace ? ["--replace"] : [])], { hook_event_name: "session_start", parent_session_id: null, session_id: id, cwd: nativeCwd, source });
const end = id => run(["role", "mistral-session-end", role], { hook_event_name: "session_end", parent_session_id: null, session_id: id, cwd, reason: "clear" });
const inbox = where => run(["msg", "inbox"], undefined, true, where);
const report = {};
report.before = inbox();
if (mode === "replacement") {
  report.refused = start(first, "startup");
  report.inactive = marker();
  report.refusedInbox = inbox();
  report.start = start(first, "startup", cwd, role, true);
  report.marker = marker();
  report.inbox = inbox();
  console.log(JSON.stringify(report));
  process.exit(0);
}
report.start = start(first, "startup", cwd, role, mode === "handoff-replace");
report.marker = marker();
if (mode === "stale-exit" || mode === "stale-clear") {
  if (mode === "stale-clear") {
    report.clear = start(second, "clear");
    report.inactive = marker();
  }
  console.log(JSON.stringify(report));
  process.exit(0);
}
if (mode === "handoff" || mode === "handoff-replace") {
  report.list = run(["role", "list", role]);
  report.targetInbox = inbox();
  report.peek = run(["msg", "inbox", "--peek"], undefined, true);
  report.completed = run(["handoff", "complete", "ho-1"], undefined, true);
  report.send = run(["msg", "send", "--to", role, "--body", "Manual original"], undefined, true);
  report.inbox = inbox();
  console.log(JSON.stringify(report));
  process.exit(0);
}
report.child = run(["role", "join", role, "--mistral-hook"], { hook_event_name: "session_start", parent_session_id: first, session_id: third, cwd, source: "startup" });
report.afterChild = marker();
report.list = run(["role", "list", role]);
report.check = run(["role", "check", role]);
const subdir = path.join(cwd, "subdir");
fs.mkdirSync(subdir);
report.inbox = inbox(subdir);
report.outside = inbox(root);
report.cross = run(["role", "join", role.replace("/tech", "/art"), "--replace"], undefined, true);
fs.writeFileSync(markerPath, JSON.stringify({ ...marker(), startTime: "0" }));
report.reused = inbox();
fs.writeFileSync(markerPath, JSON.stringify(report.marker));
report.end = end(first);
report.inactive = marker();
report.inactiveInbox = inbox();
report.clear = start(second, "clear");
report.staleEnd = end(first);
report.afterClear = marker();
report.afterClearInbox = inbox();
report.badStart = start(third, "clear", root);
report.afterFailedStart = marker();
report.afterFailedInbox = inbox();
report.retry = start(third, "clear");
report.final = marker();
console.log(JSON.stringify(report));
`;

const prelude = fixture.slice(0, fixture.indexOf("const report = {};"));
const duplicateChild =
  prelude +
  String.raw`
process.on("message", action => {
  if (action === "start") process.send({ reply: start(first, "resume"), marker: marker() });
  if (action === "clear") process.send({ reply: start(second, "clear"), marker: marker() });
  if (action === "activate") {
    // Simulate two active markers from an older writer before the uniqueness fence.
    const stat = fs.readFileSync("/proc/self/stat", "utf8");
    const startTime = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19];
    fs.writeFileSync(markerPath, JSON.stringify({ schema: 1, role, cwd, nativeId: first, pid: process.pid, startTime, active: true }));
    process.send({ reply: inbox() });
  }
  if (action === "end") process.send({ reply: end(first) });
  if (action === "inbox") process.send({ reply: inbox() });
});
`;
const duplicateFixture =
  prelude +
  String.raw`
const { spawn } = require("node:child_process");
const { once } = require("node:events");
(async () => {
  const report = { first: start(first, "startup") };
  const child = spawn(process.execPath, ["-e", childScript, cli, root, cwd, role, first, second, third], { cwd, env: { HOME: process.env.HOME, PATH: process.env.PATH }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const ask = async action => {
    const reply = once(child, "message");
    child.send(action);
    return (await reply)[0];
  };
  try {
    report.duplicate = await ask("start");
    report.duplicateInbox = await ask("inbox");
    report.rejectedClear = await ask("clear");
    report.afterRejectedClear = run(["role", "list", role]);
    report.firstInbox = inbox();
    report.ambiguousChild = await ask("activate");
    report.ambiguousParent = inbox();
    report.ambiguousList = run(["role", "list", role]);
    report.childEnd = await ask("end");
    report.restoredParent = inbox();
    report.parentEnd = end(first);
    report.retry = await ask("start");
    report.retriedInbox = await ask("inbox");
    console.log(JSON.stringify(report));
  } finally {
    child.disconnect();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
`;

describe("Mistral native hook wire", () => {
  const workspace = workspaces();
  it("binds startup, fences inactive and stale evidence, and rotates an exact same-process clear", () => {
    const ws = workspace();
    const role = `${ws.game}/tech`;
    ws.writeRegistry({
      schema: 1,
      revision: 1,
      harness: "mistral",
      roles: { [role]: { conversations: {} } },
    });
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        fixture,
        join(KIT_ROOT, "dist", "cli.js"),
        ws.coordinator,
        ws.repo,
        role,
        FIRST,
        SECOND,
        THIRD,
      ],
      {
        cwd: ws.repo,
        env: { HOME: ws.home, PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.before.err).toContain("caller-unbound");
    expect(report.start).toMatchObject({
      code: 0,
      json: { role, conversation: FIRST, harness: "mistral", bound: true },
    });
    expect(report.marker).toMatchObject({
      schema: 1,
      role,
      nativeId: FIRST,
      cwd: ws.repo,
      active: true,
      pid: expect.any(Number),
      startTime: expect.stringMatching(/^\d+$/u),
    });
    expect(report.child.err).toContain("caller-unbound");
    expect(report.afterChild).toEqual(report.marker);
    expect(report.list.json.roles[0].mistralSession).toEqual({
      nativeId: FIRST,
      cwd: ws.repo,
      pid: report.marker.pid,
      startTime: report.marker.startTime,
    });
    expect(report.check.json).toMatchObject({ ok: true, roles: [{ exists: true, socket: null }] });
    expect(report.inbox).toMatchObject({ code: 0, json: { role } });
    expect(report.outside.err).toContain("caller-unbound");
    expect(report.cross.err).toContain("caller-bound");
    expect(report.reused.err).toContain("caller-unbound");
    expect(report.end.json).toMatchObject({ schema: 1, role, conversation: FIRST, retired: true });
    expect(report.inactive.active).toBe(false);
    expect(report.inactiveInbox.err).toContain("caller-unbound");
    expect(report.clear.json).toMatchObject({ conversation: SECOND, replaced: { from: FIRST } });
    expect(report.staleEnd.json).toMatchObject({ conversation: FIRST, retired: false });
    expect(report.afterClear).toMatchObject({ nativeId: SECOND, active: true });
    expect(report.afterClearInbox.code).toBe(0);
    expect(report.badStart.err).toContain("caller-unbound");
    expect(report.afterFailedStart).toMatchObject({ nativeId: SECOND, active: false });
    expect(report.afterFailedInbox.err).toContain("caller-unbound");
    expect(report.retry.json).toMatchObject({ conversation: THIRD, replaced: { from: SECOND } });
    expect(report.final).toMatchObject({ nativeId: THIRD, active: true });
    expect(ws.registry().roles[role]!.conversations.mistral).toBe(THIRD);
  });
  it("registers a held Mistral handoff target and collects a manually guarded original after completion", () => {
    const ws = workspace();
    const role = `${ws.game}/tech`;
    const cli = join(KIT_ROOT, "dist", "cli.js");
    const env = { HOME: ws.home, PATH: process.env.PATH };
    ws.writeRegistry({
      schema: 1,
      revision: 1,
      harness: "claude",
      roles: { [role]: { conversations: { claude: SECOND } } },
    });
    for (const args of [
      ["handoff", "open", "--harness", "mistral", role],
      ["handoff", "ready", role],
      ["handoff", "send", "ho-1"],
    ]) {
      const setup = spawnSync(process.execPath, [cli, "--root", ws.coordinator, ...args], {
        cwd: ws.repo,
        env,
        encoding: "utf8",
      });
      expect(setup.status, setup.stderr).toBe(0);
    }
    const result = spawnSync(
      process.execPath,
      ["-e", fixture, cli, ws.coordinator, ws.repo, role, FIRST, SECOND, THIRD, "handoff"],
      { cwd: ws.repo, env, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.start).toMatchObject({
      code: 0,
      json: { harness: "mistral", conversation: FIRST, handoff: { state: "sent" } },
    });
    expect(report.list.json.roles[0]).toMatchObject({
      harness: "claude",
      mistralSession: { nativeId: FIRST, pid: report.marker.pid },
    });
    expect(report.targetInbox.err).toContain("caller-unbound");
    expect(report.peek.code).toBe(0);
    expect(report.completed.json).toMatchObject({
      handoff: { state: "completed" },
      started: [{ role, conversation: FIRST }],
    });
    expect(report.send.json.wake).toMatchObject({
      status: "guarded",
      evidence: { reason: "manual-inbox-required" },
    });
    expect(report.inbox.json).toMatchObject({
      role,
      count: 1,
      messages: [{ body: "Manual original" }],
    });
    expect(ws.registry().roles[role]).toMatchObject({
      harness: "mistral",
      conversations: { mistral: FIRST },
    });
  });
  it("requires explicit hook replacement for an ended, bound Mistral role", () => {
    const ws = workspace();
    const role = `${ws.game}/tech`;
    const cli = join(KIT_ROOT, "dist", "cli.js");
    ws.writeRegistry({
      schema: 1,
      revision: 1,
      harness: "mistral",
      roles: { [role]: { conversations: { mistral: SECOND } } },
    });
    const result = spawnSync(
      process.execPath,
      ["-e", fixture, cli, ws.coordinator, ws.repo, role, FIRST, SECOND, THIRD, "replacement"],
      {
        cwd: ws.repo,
        env: { HOME: ws.home, PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.refused.err).toContain("role-bound");
    expect(report.inactive).toBeNull();
    expect(report.refusedInbox.err).toContain("caller-unbound");
    expect(report.start.json).toMatchObject({ conversation: FIRST, replaced: { from: SECOND } });
    expect(report.marker.active).toBe(true);
    expect(report.inbox.code).toBe(0);
  });

  it.each(["stale-exit", "stale-clear"])(
    "refuses completion for %s and accepts an explicit live replacement",
    (mode) => {
      const ws = workspace();
      const role = `${ws.game}/tech`;
      const cli = join(KIT_ROOT, "dist", "cli.js");
      const env = { HOME: ws.home, PATH: process.env.PATH };
      ws.writeRegistry({
        schema: 1,
        revision: 1,
        harness: "claude",
        roles: { [role]: { conversations: { claude: THIRD } } },
      });
      const operator = (...args: string[]) =>
        spawnSync(process.execPath, [cli, "--root", ws.coordinator, ...args], {
          cwd: ws.repo,
          env,
          encoding: "utf8",
        });
      expect(operator("handoff", "open", "--harness", "mistral", role).status).toBe(0);
      expect(operator("handoff", "ready", role).status).toBe(0);
      expect(operator("handoff", "send", "ho-1").status).toBe(0);
      const old = spawnSync(
        process.execPath,
        ["-e", fixture, cli, ws.coordinator, ws.repo, role, FIRST, SECOND, THIRD, mode],
        { cwd: ws.repo, env, encoding: "utf8", timeout: 60_000 },
      );
      expect(old.status, old.stderr).toBe(0);
      const oldReport = JSON.parse(old.stdout);
      expect(oldReport.start.code).toBe(0);
      if (mode === "stale-clear") {
        expect(oldReport.clear.err).toContain("caller-unbound");
        expect(oldReport.inactive.active).toBe(false);
      }
      expect(operator("handoff", "complete", "ho-1").stderr).toContain("handoff-target-unbound");
      expect(JSON.parse(operator("handoff", "show", "ho-1").stdout)).toMatchObject({
        handoff: { state: "sent" },
        holds: [{ state: "active" }],
      });
      expect(ws.registry().roles[role]).toMatchObject({
        conversations: { claude: THIRD, mistral: FIRST },
      });
      const replacement = spawnSync(
        process.execPath,
        [
          "-e",
          fixture,
          cli,
          ws.coordinator,
          ws.repo,
          role,
          SECOND,
          FIRST,
          THIRD,
          "handoff-replace",
        ],
        { cwd: ws.repo, env, encoding: "utf8", timeout: 60_000 },
      );
      expect(replacement.status, replacement.stderr).toBe(0);
      const report = JSON.parse(replacement.stdout);
      expect(report.start.json).toMatchObject({
        conversation: SECOND,
        replaced: { from: FIRST },
        handoff: { state: "sent" },
      });
      expect(report.completed.json).toMatchObject({
        handoff: { state: "completed" },
        started: [{ role, conversation: SECOND }],
      });
    },
  );

  it("refuses duplicate live UUIDs for both callers and permits retry after the ambiguity clears", () => {
    const ws = workspace();
    const role = `${ws.game}/tech`;
    ws.writeRegistry({
      schema: 1,
      revision: 1,
      harness: "mistral",
      roles: { [role]: { conversations: {} } },
    });
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        duplicateFixture,
        join(KIT_ROOT, "dist", "cli.js"),
        ws.coordinator,
        ws.repo,
        role,
        FIRST,
        SECOND,
        THIRD,
        "duplicate",
        duplicateChild,
      ],
      {
        cwd: ws.repo,
        env: { HOME: ws.home, PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.first.code).toBe(0);
    expect(report.duplicate.reply.err).toContain("caller-unbound");
    expect(report.duplicate.marker).toBeNull();
    expect(report.duplicateInbox.reply.err).toContain("caller-unbound");
    expect(report.rejectedClear.reply.err).toContain("caller-unbound");
    expect(report.rejectedClear.marker).toBeNull();
    expect(report.afterRejectedClear.json.roles[0].mistralSession.nativeId).toBe(FIRST);
    expect(report.firstInbox.code).toBe(0);
    expect(report.ambiguousChild.reply.err).toContain("caller-unbound");
    expect(report.ambiguousParent.err).toContain("caller-unbound");
    expect(report.ambiguousList.json.roles[0].mistralSession).toBeNull();
    expect(report.childEnd.reply.json.retired).toBe(true);
    expect(report.restoredParent.code).toBe(0);
    expect(report.parentEnd.json.retired).toBe(true);
    expect(report.retry.reply.code).toBe(0);
    expect(report.retriedInbox.reply.code).toBe(0);
  });
});
