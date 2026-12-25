import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { runInstruct } from "./instruct.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";
import { id, workspace } from "./testing/workspace.ts";

const instruct = command(runInstruct, "instruct");
const start = command(runStart, "start");
const restart = command(runRestart, "restart");

test("a session gets its instructions whole once, and then only what changed", async (t) => {
  const { root, run, sent, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  const body = () => {
    const args = sent.at(-1)!;
    return readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
  };
  const key = () => sent.at(-1)![sent.at(-1)!.indexOf("--key") + 1];
  const file = join(root, "ada.md");
  writeFileSync(file, "Share each report.\n");
  state.appInstructions = { ada: file };
  assert.equal((await run(start, "--harness", "claude")).code, 0);
  const whole = body();
  assert.match(whole, /^Workspace Kit started or resumed this session\. These are your startup/);
  assert.match(whole, /\nSession ada of crew ada[^]*Share each report\./);
  const first = key();

  await run(instruct, "--session", "ada");
  assert.deepEqual([key(), body()], [first, whole], "an unchanged text is the same message");

  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  await run(instruct, "--session", "ada");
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
  await run(instruct, "--session", "ada");
  assert.deepEqual([key(), body(), sent.length], [last, changed, count + 1]);
  await run(instruct, "--session", "ada");
  assert.equal(key(), last);

  writeFileSync(file, "Share no report.\n");
  await run(instruct, "--session", "ada");
  assert.match(body(), /\n## App instructions: [^]*Share no report\./);
  assert.doesNotMatch(body(), /work items/);

  // A text that comes back is a new message.
  writeFileSync(file, "Share each report.\n");
  state.work = {};
  await run(instruct, "--session", "ada");
  assert.notEqual(key(), first);
  assert.match(body(), /Now:\n- Your work items: none/);
});

test("after a change of the instructions, /clear in a running Claude session still shows them", async (t) => {
  const { root, run, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  await run(start);
  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  await run(instruct, "--session", "ada");
  const file = join(root, `.workspace-kit/session-frontends/${id(1)}.settings.json`);
  const { hooks } = JSON.parse(readFileSync(file, "utf8")) as {
    hooks: { SessionStart: { hooks: { command: string }[] }[] };
  };
  const { command: show } = hooks.SessionStart.at(-1)!.hooks[0]!;
  const shown = execFileSync("sh", ["-c", show], { encoding: "utf8" });
  assert.match(shown, /Your work items: ada:ada-0001\./);
});

test("instructions that cannot be read cost only their session, and start still reports", async (t) => {
  const { root, run, state } = workspace(t, (dir) => [
    crew(
      "ada",
      { cwd: dir },
      { harness: "claude", conversation: id(1) },
      { harness: "codex", conversation: id(3) },
    ),
    crew("ops", { cwd: dir }, { harness: "claude", conversation: id(2) }),
  ]);
  const [second] = state.crews[0]!.sessions.splice(1);
  await run(start, "ada");
  state.crews[0]!.sessions.push(second!);
  state.appInstructions = { ada: join(root, "missing.md") };
  const { code, report } = await run(start);
  assert.equal(code, 1);
  assert.deepEqual(
    report.problems.map(({ code: found, subject }: any) => [found, subject]),
    [
      ["session-blocked", "ada-2"],
      ["instructions-not-sent", "ada"],
    ],
  );
  assert.equal(report.sessions.find(({ name }: any) => name === "ops").state, "live");
});

test("after a restart the message names the restart and the changed mode", async (t) => {
  const { root, run, sent } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  await run(start);
  writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 7, mode: "bypass" }));
  const { code, report } = await run(restart, "--session", "ada");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const args = sent.at(-1)!;
  const body = readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
  assert.match(
    body,
    /^Workspace Kit restarted this session with workspace-kit restart\. Your startup/,
  );
  assert.match(
    body,
    /\n\nNow:\n- Permission mode: bypass\.\n\nBefore:\n- Permission mode: auto\.\n\nEnd of/,
  );
  assert.equal(args.includes("--fyi"), false);
});

test("a message that changes only kit versions wakes nobody", async (t) => {
  const { root, run, sent, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  const send = async () => {
    await run(instruct, "--session", "ada");
    return sent.at(-1)!.includes("--fyi");
  };
  installKit(root, "workspace-kit", "98.0.0");
  await run(start);
  assert.equal(sent.at(-1)!.includes("--fyi"), false);
  installKit(root, "workspace-kit", "99.0.0");
  assert.equal(await send(), true);
  installKit(root, "workspace-kit", "99.0.1");
  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  assert.equal(await send(), false);
});

test("start tells a running session that its crew has another one, once", async (t) => {
  const { run, sent, state } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  const toAda = () => sent.filter((args) => args[args.indexOf("--session") + 1] === "ada");
  await run(start);
  const { code, report } = await run(start, "ada", "--harness", "codex");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const args = toAda().at(-1)!;
  const body = readFileSync(args[args.indexOf("--body-file") + 1]!, "utf8");
  assert.match(body, /^The sessions of your crew changed\. /);
  assert.match(body, /Now:\n- Other sessions of the crew: ada-2 \(codex\)\.\n\nEnd of/);
  assert.equal(toAda().length, 2);
  await run(start);
  assert.equal(toAda().length, 2);

  state.crews[0]!.sessions.pop();
  await run(start);
  assert.equal(toAda().length, 3);
});
