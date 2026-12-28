// Exercise the hook wire through an actual ancestor process and the compiled CLI, with synthetic
// Vibe hook IDs. This fixture uses no native model or transcript.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { workspaces } from "../lib/cases.ts";
import { KIT_ROOT, type Workspace } from "../lib/workspace.ts";

const FIRST = "00000000-0000-4000-8000-0000000000e1";
const SECOND = "00000000-0000-4000-8000-0000000000e2";
const THIRD = "00000000-0000-4000-8000-0000000000e3";

const fixture = String.raw`
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [cli, root, cwd, role, first, second, third, childScript] = process.argv.slice(1);
process.title = "vibe-rs";
const markerPath = path.join(root, ".coordination-kit", "vibe-sessions", process.pid + ".json");
const marker = () => fs.existsSync(markerPath) ? JSON.parse(fs.readFileSync(markerPath, "utf8")) : null;
const run = (args, input, shell = false, where = cwd) => {
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, ...(shell ? { VIBE_SESSION: "1" } : {}) };
  const result = spawnSync(process.execPath, [cli, "--workspace", root, "--format=json", ...args], { cwd: where, env, input: input ? JSON.stringify(input) : undefined, encoding: "utf8" });
  return { code: result.status, err: result.stderr, json: result.stdout ? JSON.parse(result.stdout) : null };
};
const start = (id, source, nativeCwd = cwd) => run(["session", "join", role, "--vibe-hook"], { hook_event_name: "session_start", parent_session_id: null, session_id: id, cwd: nativeCwd, source });
const end = id => run(["session", "end", role], { hook_event_name: "session_end", parent_session_id: null, session_id: id, cwd, reason: "clear" });
const list = where => run(["msg", "list"], undefined, true, where);
const report = {};
report.before = list();
report.start = start(first, "startup");
report.marker = marker();
report.child = run(["session", "join", role, "--vibe-hook"], { hook_event_name: "session_start", parent_session_id: first, session_id: third, cwd, source: "startup" });
report.afterChild = marker();
report.list = run(["session", "list"]);
const subdir = path.join(cwd, "subdir");
fs.mkdirSync(subdir);
report.listed = list(subdir);
report.outside = list(root);
report.cross = run(["session", "join", role.replace("/tech", "/art")], undefined, true);
fs.writeFileSync(markerPath, JSON.stringify({ ...marker(), startTime: "0" }));
report.reused = list();
fs.writeFileSync(markerPath, JSON.stringify(report.marker));
report.end = end(first);
report.inactive = marker();
report.inactiveList = list();
report.clear = start(second, "clear");
report.staleEnd = end(first);
report.afterClear = marker();
report.afterClearList = list();
report.badStart = start(third, "clear", root);
report.afterFailedStart = marker();
report.afterFailedList = list();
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
    const mac = process.platform === "darwin";
    const stat = mac
      ? spawnSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], { env: { LC_ALL: "C", TZ: "UTC" }, encoding: "utf8" }).stdout
      : fs.readFileSync("/proc/self/stat", "utf8");
    const startTime = mac
      ? String(Date.parse(stat.trim() + " UTC") / 1000)
      : stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[19];
    fs.writeFileSync(markerPath, JSON.stringify({ schema: 2, address: role, cwd, conversation: first, pid: process.pid, startTime, active: true }));
    process.send({ reply: list() });
  }
  if (action === "end") process.send({ reply: end(first) });
  if (action === "list") process.send({ reply: list() });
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
    report.duplicateList = await ask("list");
    report.rejectedClear = await ask("clear");
    report.afterRejectedClear = run(["session", "list"]);
    report.firstList = list();
    report.ambiguousChild = await ask("activate");
    report.ambiguousParent = list();
    report.ambiguousList = run(["session", "list"]);
    report.childEnd = await ask("end");
    report.restoredParent = list();
    report.parentEnd = end(first);
    report.retry = await ask("start");
    report.retriedList = await ask("list");
    console.log(JSON.stringify(report));
  } finally {
    child.disconnect();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
`;

/**
 * Run `script` with the CLI, the workspace's root and checkout, its tech role, the three hook IDs
 * and `extra`; returns the report it prints.
 */
function runFixture(ws: Workspace, script: string, ...extra: string[]) {
  const result = spawnSync(
    process.execPath,
    [
      "-e",
      script,
      join(KIT_ROOT, "dist", "cli.js"),
      ws.coordinator,
      ws.repo,
      `${ws.game}/tech`,
      FIRST,
      SECOND,
      THIRD,
      ...extra,
    ],
    {
      cwd: ws.repo,
      env: { HOME: ws.home, PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 60_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

/** The Vibe live session of the role's first session in a `session list` result. */
function frontend(list: { json: { roles: Record<string, unknown>[] } }, address: string) {
  const found = list.json.roles.find((role) => role.address === address) as {
    sessions: { frontend: Record<string, unknown> | null }[];
  };
  return found.sessions[0]!.frontend;
}

describe("Vibe native hook wire", () => {
  const workspace = workspaces();
  it("joins on startup, fences inactive and stale evidence, and moves on an exact same-process clear", () => {
    const ws = workspace();
    const address = `${ws.game}/tech`;
    const report = runFixture(ws, fixture);
    expect(report.before.err).toContain("caller-unbound");
    expect(report.start).toMatchObject({
      code: 0,
      json: {
        address: address,
        joined: true,
        session: { conversation: FIRST, harness: "vibe", name: "fixture-tech" },
      },
    });
    expect(report.marker).toMatchObject({
      schema: 2,
      address,
      conversation: FIRST,
      cwd: ws.repo,
      active: true,
      pid: expect.any(Number),
      startTime: expect.stringMatching(/^\d+$/u),
    });
    expect(report.child.err).toContain("caller-unbound");
    expect(report.afterChild).toEqual(report.marker);
    expect(frontend(report.list, address)).toEqual({
      conversation: FIRST,
      cwd: ws.repo,
      pid: report.marker.pid,
      startTime: report.marker.startTime,
    });
    expect(report.listed).toMatchObject({ code: 0, json: { address: address } });
    expect(report.outside.err).toContain("caller-unbound");
    expect(report.cross.err).toContain("session-in-role");
    expect(report.reused.err).toContain("caller-unbound");
    expect(report.end.json).toMatchObject({
      conversation: FIRST,
      address: address,
      retired: true,
      schema: 2,
    });
    expect(report.inactive.active).toBe(false);
    expect(report.inactiveList.err).toContain("caller-unbound");
    expect(report.clear.json).toMatchObject({
      cleared: { from: FIRST },
      session: { conversation: SECOND },
    });
    expect(report.staleEnd.json).toMatchObject({ conversation: FIRST, retired: false });
    expect(report.afterClear).toMatchObject({ conversation: SECOND, active: true });
    expect(report.afterClearList.code).toBe(0);
    expect(report.badStart.err).toContain("caller-unbound");
    expect(report.afterFailedStart).toMatchObject({ conversation: SECOND, active: false });
    expect(report.afterFailedList.err).toContain("caller-unbound");
    expect(report.retry.json).toMatchObject({
      cleared: { from: SECOND },
      session: { conversation: THIRD },
    });
    expect(report.final).toMatchObject({ conversation: THIRD, active: true });
    // Each clear appends the conversation it left, as a Claude clear does.
    expect(ws.registry().sessions).toMatchObject([
      { clearedFrom: [FIRST, SECOND], conversation: THIRD, hookedAt: expect.any(String) as string },
    ]);
  });
  it("refuses duplicate live UUIDs for both callers and permits retry after the ambiguity clears", () => {
    const ws = workspace();
    const address = `${ws.game}/tech`;
    const report = runFixture(ws, duplicateFixture, duplicateChild);
    expect(report.first.code).toBe(0);
    expect(report.duplicate.reply.err).toContain("caller-unbound");
    expect(report.duplicate.marker).toBeNull();
    expect(report.duplicateList.reply.err).toContain("caller-unbound");
    expect(report.rejectedClear.reply.err).toContain("caller-unbound");
    expect(report.rejectedClear.marker).toBeNull();
    expect(frontend(report.afterRejectedClear, address)!.conversation).toBe(FIRST);
    expect(report.firstList.code).toBe(0);
    expect(report.ambiguousChild.reply.err).toContain("caller-unbound");
    expect(report.ambiguousParent.err).toContain("caller-unbound");
    expect(frontend(report.ambiguousList, address)).toBeNull();
    expect(report.childEnd.reply.json.retired).toBe(true);
    expect(report.restoredParent.code).toBe(0);
    expect(report.parentEnd.json.retired).toBe(true);
    expect(report.retry.reply.code).toBe(0);
    expect(report.retriedList.reply.code).toBe(0);
  });
});
