import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { scratchDirectory, writeUserConfig } from "../../core/testFixtures.ts";
import type { Harness } from "../../registry/schema.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { codes, workspace } from "../testing/workspace.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { updateHarness } from "./update.ts";

const start = command(runStart);
const restart = command(runRestart);

test("a start and a restart first update the harnesses that they launch", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  const updated: Harness[] = [];
  const notices: string[] = [];
  ports.notice = (line) => notices.push(line);
  ports.updateHarness = async (harness) => {
    updated.push(harness);
  };
  await run(start, "--harness", "claude");
  assert.deepEqual(updated.splice(0), ["claude"]);
  assert.deepEqual(notices, ["updating claude"]);
  // It runs already.
  await run(start, "--harness", "claude");
  assert.deepEqual(updated.splice(0), []);
  await run(restart, "ada");
  assert.deepEqual(updated.splice(0), ["claude"]);
  // A server has its sessions.
  await run(start, "--harness", "pi-roam");
  assert.deepEqual(updated.splice(0), []);
  // A restart of the app server would end the turn.
  ports.codexBusy = async () => true;
  await run(start, "--harness", "codex");
  assert.deepEqual(updated.splice(0), []);
  writeUserConfig({ autoUpdate: false });
  await run(restart, "ada", "--harness", "claude");
  assert.deepEqual(updated, []);
});

test("a start that is refused updates nothing", async (t) => {
  const { frontend, ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  await run(start, "--harness", "claude");
  const updated: Harness[] = [];
  ports.updateHarness = async (harness) => {
    updated.push(harness);
  };
  const chosen = command((own, request) =>
    runStart(own, { ...request, choice: { model: "opus" } }),
  );
  frontend("ada").exit();
  await assert.rejects(run(chosen, "--harness", "claude"), /ada \(claude\) exists/);
  await assert.rejects(run(start, "--harness", "claude", "--trust", "/"), /no selected session/);
  assert.deepEqual(updated, []);
});

test("two starts do not update a harness at the same time", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  let running = 0;
  let most = 0;
  ports.updateHarness = async () => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((done) => {
      setTimeout(done, 100);
    });
    running -= 1;
  };
  await Promise.allSettled([1, 2].map(() => run(start, "--harness", "claude")));
  assert.equal(most, 1);
});

test("a failed update is a warning, and the session starts", async (t) => {
  const { ports, run } = workspace(t, (dir) => [role("ada", { cwd: dir })]);
  ports.updateHarness = async () => {
    throw new Error("no network");
  };
  const { code, report } = await run(start, "--harness", "claude");
  assert.equal(code, 0);
  assert.deepEqual(codes({ problems: report.warnings }), ["harness-not-updated"]);
});

test("an update that fails gives the last line that it printed", async () => {
  const bin = join(scratchDirectory("update-"), "bin");
  mkdirSync(bin);
  const file = join(bin, "codex");
  writeFileSync(file, '#!/bin/sh\necho "trying $1" >&2\necho "no route" >&2\nexit 1\n');
  chmodSync(file, 0o755);
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  await assert.rejects(updateHarness("codex", env), { message: "codex update: no route" });
  writeFileSync(file, "#!/bin/sh\necho downloading\nexec sleep 60\n");
  await assert.rejects(updateHarness("codex", env, 500), {
    message: "codex update: stopped after 0.5 s",
  });
});
