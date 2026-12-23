// A running Vibe session of an app's only crew through `crew add`: an actual Linux ancestor and
// the compiled CLI, with synthetic Vibe hook IDs.
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { expect, it } from "vitest";

import { workspaces } from "../lib/cases.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

const APP = "game-coordinator";
const MAIN = `${APP}/main`;
const CONVERSATION = "00000000-0000-4000-8000-0000000000e1";

const fixture = String.raw`
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [cli, root, crew, conversation] = process.argv.slice(1);
process.title = "vibe-rs";
const markerPath = path.join(root, ".coordination-kit", "mistral-sessions", process.pid + ".json");
const marker = () => JSON.parse(fs.readFileSync(markerPath, "utf8"));
const run = (args, input, shell = false) => {
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, ...(shell ? { VIBE_SESSION: "1" } : {}) };
  const result = spawnSync(process.execPath, [cli, "--root", root, "--format=json", ...args], { cwd: root, env, input: input ? JSON.stringify(input) : undefined, encoding: "utf8" });
  return { code: result.status, err: result.stderr, json: result.stdout ? JSON.parse(result.stdout) : null };
};
const hook = (name, extra) => ({ hook_event_name: name, parent_session_id: null, session_id: conversation, cwd: root, ...extra });
const start = source => run(["crew", "join", crew, "--mistral-hook"], hook("session_start", { source }));
const report = {};
report.start = start("startup");
report.added = run(["crew", "add", crew + "/review"], undefined, true);
report.marker = marker();
report.check = run(["crew", "check"]);
report.inbox = run(["msg", "inbox"], undefined, true);
report.before = run(["crew", "list"]);
report.resume = start("resume");
report.after = run(["crew", "list"]);
report.end = run(["session", "end", crew], hook("session_end", { reason: "exit" }));
console.log(JSON.stringify(report));
`;

const workspace = workspaces();

it("keeps a running Vibe session of the only crew through crew add, under its old crew name", () => {
  const ws = workspace();
  const result = spawnSync(
    process.execPath,
    ["-e", fixture, join(KIT_ROOT, "dist", "cli.js"), ws.coordinator, APP, CONVERSATION],
    {
      cwd: ws.coordinator,
      encoding: "utf8",
      env: { HOME: ws.home, PATH: process.env.PATH },
      timeout: 60_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.start).toMatchObject({ code: 0, json: { crew: APP, joined: true } });
  expect(report.added, report.added.err).toMatchObject({
    code: 0,
    json: { renamed: { from: APP, to: MAIN } },
  });
  expect(report.marker).toMatchObject({ active: true, conversation: CONVERSATION, crew: MAIN });
  expect(report.check.json).toMatchObject({
    sessions: [{ crew: MAIN, exists: true, name: APP, running: true }],
  });
  // A shell command of the session acts as APP/main.
  expect(report.inbox).toMatchObject({ code: 0, json: { crew: MAIN } });
  // The hook still names APP, which is the default crew: it finds the session and changes nothing.
  expect(report.resume, report.resume.err).toMatchObject({
    code: 0,
    json: { crew: MAIN, joined: false, session: { conversation: CONVERSATION, name: APP } },
  });
  expect(report.after.json).toEqual(report.before.json);
  expect(report.end.json).toMatchObject({ conversation: CONVERSATION, crew: MAIN, retired: true });
});
