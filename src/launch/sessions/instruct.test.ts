import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { codes, id, workspace } from "../testing/workspace.ts";
import { runInstruct } from "./instruct.ts";
import { runStart } from "./start.ts";

const instruct = command(runInstruct);
const start = command(runStart);

/**
 * The role ada/tech with a Codex and a Claude session in one working directory, and ops without
 * any.
 */
const roles = (root: string) => [
  role(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  role("ops", { cwd: root }),
];
const CODEX = ["--harness", "codex"];

test("instruct reaches only a session that is live as its settings say", async (t) => {
  const { ck, frontend, run, sent, state, tmuxCalls } = workspace(t, roles);
  const send = () => run(instruct, "--name", "ada-tech");
  const missing = await send();
  assert.equal(missing.code, 1);
  assert.equal(missing.report.sessions[0].startupMessage.state, "not-sent");
  assert.equal(missing.report.schema, 7);
  assert.deepEqual(missing.report.problems, [
    {
      code: "instructions-not-sent",
      message:
        "startup instructions not sent: the session does not run. " +
        "Run session start ada/tech --harness codex, which sends them",
      subject: "ada/tech (codex)",
    },
  ]);
  assert.equal(missing.report.sessions[0].startupMessage.reason, "The session does not run");
  await run(start, ...CODEX);
  sent.length = 0;
  tmuxCalls.length = 0;
  const { process } = frontend("ada-tech");
  process.remoteRequested = false;
  const local = await send();
  assert.equal(local.code, 1);
  // The one command that solves the problem also sends the instructions.
  assert.deepEqual(codes(local.report), ["settings-not-applied"]);
  process.remoteRequested = true;
  process.conversation = id(9);
  assert.equal((await send()).report.sessions[0].startupMessage.state, "not-sent");
  process.conversation = id(1);
  assert.deepEqual(sent, []);
  const reached = await send();
  assert.equal(reached.code, 0);
  assert.deepEqual(codes(reached.report), []);
  assert.equal(sent.length, 1);
  assert.ok(tmuxCalls.every(([name]) => name === "capture-pane"));
  // A failed send leaves the outcome unverified, which exits 1 like an unsent one.
  const { sendMessage, sessionList } = ck;
  ck.sendMessage = async () => {
    throw new Error("store locked");
  };
  const failed = await send();
  assert.equal(failed.code, 1);
  assert.equal(failed.report.sessions[0].startupMessage.state, "unverified");
  assert.match(
    failed.report.problems[0].message,
    /: It is unknown whether the message was stored: .*store locked\. Run session instruct ada\/tech --harness codex$/,
  );
  // The session's record changes after the command has read it.
  ck.sendMessage = sendMessage;
  ck.sessionList = () => {
    const list = sessionList();
    state.roles[0]!.sessions[0]!.conversation = id(8);
    return list;
  };
  const changed = await send();
  assert.match(changed.report.sessions[0].startupMessage.reason, /record changed; retry/);
  assert.equal(sent.length, 1);
});

test("instructions that cannot be written cost only the sessions that need them", async (t) => {
  const { root, run, sent, state } = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }, { conversation: id(1) }),
    role("ops", { cwd: join(dir, "ops") }, { conversation: id(2) }),
  ]);
  await run(start);
  sent.length = 0;
  // A directory in place of the file cannot be read.
  const unreadable = join(root, "ops.md");
  mkdirSync(unreadable);
  state.projectInstructions = { ops: unreadable };
  const { code, report } = await run(instruct, "--all");
  assert.equal(code, 1);
  const [ada, ops] = report.sessions;
  assert.equal(ada.startupMessage.state, "sent");
  assert.equal(ops.instructions, null);
  assert.match(ops.startupMessage.reason, /Project instructions unreadable: .*ops\.md/);
  assert.deepEqual(codes(report), ["instructions-not-sent"]);
});
