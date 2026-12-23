import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { runRestart } from "./restart.ts";
import { runSessionCommand } from "./sessions.ts";
import { runStart } from "./start.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";
import { id, workspace } from "./testing/workspace.ts";

const sessions = command(runSessionCommand);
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

  await run(sessions, "instructions", "send", "--session", "ada");
  assert.deepEqual([key(), body()], [first, whole], "an unchanged text is the same message");

  state.work = { ada: { items: ["ada:ada-0001"], lost: [] } };
  await run(sessions, "instructions", "send", "--session", "ada");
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
  await run(sessions, "instructions", "send", "--session", "ada");
  assert.deepEqual([key(), body(), sent.length], [last, changed, count + 1]);
  await run(sessions, "instructions", "send", "--session", "ada");
  assert.equal(key(), last);

  writeFileSync(file, "Share no report.\n");
  await run(sessions, "instructions", "send", "--session", "ada");
  assert.match(body(), /\n## App instructions: [^]*Share no report\./);
  assert.doesNotMatch(body(), /work items/);

  // A text that comes back is a new message.
  writeFileSync(file, "Share each report.\n");
  state.work = {};
  await run(sessions, "instructions", "send", "--session", "ada");
  assert.notEqual(key(), first);
  assert.match(body(), /Now:\n- Your work items: none/);
});

test("after a restart the message names the restart and the changed mode", async (t) => {
  const { root, run, sent } = workspace(t, (dir) => [
    crew("ada", { cwd: dir }, { harness: "claude", conversation: id(1) }),
  ]);
  await run(start);
  writeFileSync(
    join(root, "workspace-kit.json"),
    JSON.stringify({ schema: 6, harnesses: { claude: { mode: "bypass" } } }),
  );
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
    await run(sessions, "instructions", "send", "--session", "ada");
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
