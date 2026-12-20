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
const [cli, root, cwd, role, first, second, third, mode] = process.argv.slice(1);
process.title = "vibe-rs";
const markerPath = path.join(root, ".coordination-kit", "mistral-sessions", process.pid + ".json");
const marker = () => JSON.parse(fs.readFileSync(markerPath, "utf8"));
const run = (args, input, shell = false, where = cwd) => {
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, ...(shell ? { VIBE_SESSION: "1" } : {}) };
  const result = spawnSync(process.execPath, [cli, "--root", root, ...args], { cwd: where, env, input: input ? JSON.stringify(input) : undefined, encoding: "utf8" });
  return { code: result.status, err: result.stderr, json: result.stdout ? JSON.parse(result.stdout) : null };
};
const start = (id, source, nativeCwd = cwd, address = role) => run(["role", "join", address, "--mistral-hook"], { hook_event_name: "session_start", parent_session_id: null, session_id: id, cwd: nativeCwd, source });
const end = id => run(["role", "mistral-session-end", role], { hook_event_name: "session_end", parent_session_id: null, session_id: id, cwd, reason: "clear" });
const inbox = where => run(["msg", "inbox"], undefined, true, where);
const report = {};
report.before = inbox();
report.start = start(first, "startup");
report.marker = marker();
if (mode === "handoff") {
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
});
