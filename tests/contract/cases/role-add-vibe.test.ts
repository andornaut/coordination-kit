// A running Vibe session of a project's only role through `role add`: an actual ancestor process and
// the compiled CLI, with synthetic Vibe hook IDs.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { workspaces } from "../lib/cases.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

const PROJECT = "game-coordinator";
const MAIN = `${PROJECT}/main`;
const CONVERSATION = "00000000-0000-4000-8000-0000000000e1";

const fixture = String.raw`
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [cli, root, role, conversation] = process.argv.slice(1);
process.title = "vibe-rs";
const markerPath = path.join(root, ".coordination-kit", "vibe-sessions", process.pid + ".json");
const marker = () => JSON.parse(fs.readFileSync(markerPath, "utf8"));
const run = (args, input, shell = false) => {
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, ...(shell ? { VIBE_SESSION: "1" } : {}) };
  const result = spawnSync(process.execPath, [cli, "--workspace", root, "--format=json", ...args], { cwd: root, env, input: input ? JSON.stringify(input) : undefined, encoding: "utf8" });
  return { code: result.status, err: result.stderr, json: result.stdout ? JSON.parse(result.stdout) : null };
};
const hook = (name, extra) => ({ hook_event_name: name, parent_session_id: null, session_id: conversation, cwd: root, ...extra });
const start = source => run(["session", "join", role, "--vibe-hook"], hook("session_start", { source }));
const report = {};
report.start = start("startup");
report.added = run(["role", "add", role + "/review"], undefined, true);
report.marker = marker();
report.listed = run(["msg", "list"], undefined, true);
report.before = run(["session", "list"]);
report.resume = start("resume");
report.after = run(["session", "list"]);
report.end = run(["session", "end", role], hook("session_end", { reason: "exit" }));
console.log(JSON.stringify(report));
`;

const workspace = workspaces();

it("keeps a running Vibe session of the only role through role add, under its old role name", () => {
  const ws = workspace();
  const result = spawnSync(
    process.execPath,
    ["-e", fixture, join(KIT_ROOT, "dist", "cli.js"), ws.coordinator, PROJECT, CONVERSATION],
    {
      cwd: ws.coordinator,
      encoding: "utf8",
      env: { HOME: ws.home, PATH: process.env.PATH },
      timeout: 60_000,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.end.json).toMatchObject({ workspace: realpathSync(ws.coordinator) });
  expect(report.start).toMatchObject({ code: 0, json: { address: PROJECT, joined: true } });
  expect(report.added, report.added.err).toMatchObject({
    code: 0,
    json: { renamed: { from: PROJECT, to: MAIN } },
  });
  expect(report.marker).toMatchObject({ active: true, conversation: CONVERSATION, address: MAIN });
  expect(report.before.json.roles).toContainEqual(
    expect.objectContaining({
      address: MAIN,
      sessions: [
        expect.objectContaining({
          frontend: expect.objectContaining({ conversation: CONVERSATION }),
          name: PROJECT,
        }),
      ],
    }),
  );
  // A shell command of the session acts as PROJECT/main.
  expect(report.listed).toMatchObject({ code: 0, json: { address: MAIN } });
  // The hook still names PROJECT, which is the default role: it finds the session and changes
  // nothing.
  expect(report.resume, report.resume.err).toMatchObject({
    code: 0,
    json: { address: MAIN, joined: false, session: { conversation: CONVERSATION, name: PROJECT } },
  });
  expect(report.after.json).toEqual(report.before.json);
  expect(report.end.json).toMatchObject({
    conversation: CONVERSATION,
    address: MAIN,
    retired: true,
  });
});
