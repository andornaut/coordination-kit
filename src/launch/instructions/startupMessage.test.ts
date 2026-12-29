import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { runInstruct } from "../sessions/instruct.ts";
import { runRestart } from "../sessions/restart.ts";
import { runStart } from "../sessions/start.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { writeSettings } from "../testing/settings.ts";
import { id, workspace } from "../testing/workspace.ts";

const instruct = command(runInstruct);
const start = command(runStart);
const restart = command(runRestart);

test("a session gets its instructions whole once, and then only what changed", async (t) => {
  const { root, run, sent, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  const body = () => {
    const args = sent.at(-1)!;
    return args.body;
  };
  const key = () => sent.at(-1)!.key;
  const file = join(root, "ada.md");
  writeFileSync(file, "Share each report.\n");
  state.projectInstructions = { ada: file };
  assert.equal((await run(start, "--harness", "claude")).code, 0);
  const whole = body();
  assert.match(whole, /^This session was started or resumed\. These are your startup/);
  assert.match(whole, /\nYou are the session ada \(claude\)\.[^]*Share each report\./);
  const first = key();

  await run(instruct, "--name", "ada");
  assert.deepEqual([key(), body()], [first, whole], "an unchanged text is the same message");

  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  await run(instruct, "--name", "ada");
  const changed = body();
  assert.match(
    changed,
    /^Sent on request to a running session\. It was not restarted\. .* changed since/,
  );
  assert.match(
    changed,
    /\n\nNow:\n- Your work items: ada:ada-0001\.\n\nBefore:\n- Your work items: none\.\n\nEnd of/,
  );

  // A text that differs only in its spacing is the same message again.
  const [last, count] = [key(), sent.length];
  writeFileSync(file, "Share each report.\n\n\n");
  await run(instruct, "--name", "ada");
  assert.deepEqual([key(), body(), sent.length], [last, changed, count + 1]);
  await run(instruct, "--name", "ada");
  assert.equal(key(), last);

  writeFileSync(file, "Share no report.\n");
  await run(instruct, "--name", "ada");
  assert.match(body(), /\n## Project instructions: [^]*Share no report\./);
  assert.doesNotMatch(body(), /work items/);

  // A text that comes back is a new message.
  writeFileSync(file, "Share each report.\n");
  state.work = {};
  await run(instruct, "--name", "ada");
  assert.notEqual(key(), first);
  assert.match(body(), /Now:\n- Your work items: none/);
});

test("after a change of the instructions, /clear in a running Claude session still shows them", async (t) => {
  const { root, run, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  await run(start);
  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  await run(instruct, "--name", "ada");
  const file = join(root, `.coordination-kit/launch/session-frontends/${id(1)}.settings.json`);
  const { hooks } = JSON.parse(readFileSync(file, "utf8")) as {
    hooks: { SessionStart: { matcher: string; hooks: { command: string }[] }[] };
  };
  const { command: show } = hooks.SessionStart.find(({ matcher }) => matcher === "clear")!
    .hooks[0]!;
  const shown = execFileSync("sh", ["-c", show], { encoding: "utf8" });
  assert.match(shown, /Your work items: ada:ada-0001\./);
});

test("instructions that cannot be read cost only their session, and start still reports", async (t) => {
  const { root, run, state } = workspace(t, (dir) => [
    role(
      "ada",
      { cwd: dir },
      { harness: "claude", conversation: id(1) },
      { harness: "codex", conversation: id(3) },
    ),
    role("ops", { cwd: dir }, { harness: "claude", conversation: id(2) }),
  ]);
  const [second] = state.roles[0]!.sessions.splice(1);
  await run(start, "ada");
  state.roles[0]!.sessions.push(second!);
  state.projectInstructions = { ada: join(root, "missing.md") };
  const { code, report } = await run(start);
  assert.equal(code, 1);
  assert.deepEqual(
    report.problems.map(({ code: found, subject }: any) => [found, subject]),
    [
      ["session-blocked", "ada (codex)"],
      ["instructions-not-sent", "ada (claude)"],
    ],
  );
  assert.equal(report.sessions.find(({ name }: any) => name === "ops").state, "live");
});

test("after a restart the message names the restart and the changed mode", async (t) => {
  const { root, run, sent } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  await run(start);
  writeSettings(root, { mode: "bypass" });
  const { code, report } = await run(restart, "--name", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const args = sent.at(-1)!;
  const body = args.body;
  assert.match(body, /^This session was restarted with session restart\. Your startup/);
  assert.match(
    body,
    /\n\nNow:\n- Permission mode: bypass\.\n\nBefore:\n- Permission mode: auto\.\n\nEnd of/,
  );
});

test("start tells a running session that its role has another one, once", async (t) => {
  const { run, sent, state } = workspace(t, (dir) => [
    role("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  const toAda = () => sent.filter((args) => args.session === "ada");
  await run(start);
  const { code, report } = await run(start, "ada", "--harness", "codex");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const args = toAda().at(-1)!;
  const body = args.body;
  assert.match(body, /^The sessions of your role changed\. /);
  assert.match(body, /Now:\n- Other sessions of the role: ada \(codex\)\.\n\nEnd of/);
  assert.equal(toAda().length, 2);
  await run(start);
  assert.equal(toAda().length, 2);

  state.roles[0]!.sessions.pop();
  await run(start);
  assert.equal(toAda().length, 3);
});
