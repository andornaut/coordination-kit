import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { runSessionCommand } from "./sessions.ts";
import { runStart } from "./start.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordination-kit.ts";
import { id, workspace } from "./testing/workspace.ts";

const sessions = command(runSessionCommand);
const start = command(runStart, "start");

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
