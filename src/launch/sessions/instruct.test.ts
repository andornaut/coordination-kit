import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { runInstruct } from "./instruct.ts";
import { runStart } from "./start.ts";
import { command } from "../testing/command.ts";
import { crew } from "../testing/coordinationKit.ts";
import { codes, id, workspace } from "../testing/workspace.ts";

const instruct = command(runInstruct, "instruct");
const start = command(runStart, "start");

/** The crew ada/tech with a Codex and a Claude session in one working directory, and ops without any. */
const crews = (root: string) => [
  crew(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  crew("ops", { cwd: root }),
];
const CODEX = ["--harness", "codex"];

test("instruct --session reaches only a session that is live as its settings say", async (t) => {
  const { frontend, ports, run, sent, state, tmuxCalls } = workspace(t, crews);
  const send = () => run(instruct, "--session", "ada-tech");
  const missing = await send();
  assert.equal(missing.code, 1);
  assert.equal(missing.report.sessions[0].startupMessage.state, "not-sent");
  assert.equal(missing.report.schema, 6);
  assert.deepEqual(missing.report.problems, [
    {
      code: "instructions-not-sent",
      message:
        "startup instructions not sent: the session does not run. " +
        "Run workspace-kit start --session ada-tech, which sends them",
      subject: "ada-tech",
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
  const { ck } = ports;
  ports.ck = (dir, args, env) =>
    args[0] === "msg" ? { status: 1, stderr: "store locked" } : ck!(dir, args, env);
  const failed = await send();
  assert.equal(failed.code, 1);
  assert.equal(failed.report.sessions[0].startupMessage.state, "unverified");
  assert.match(
    failed.report.problems[0].message,
    /: It is unknown whether the message was stored: .*store locked\. Run workspace-kit instruct --session ada-tech$/,
  );
  // The session's record changes after the command has read it.
  ports.ck = (dir, args, env) => {
    const reply = ck!(dir, args, env);
    state.crews[0]!.sessions[0]!.conversation = id(8);
    return reply;
  };
  const changed = await send();
  assert.match(changed.report.sessions[0].startupMessage.reason, /record .* changed; retry/);
  assert.equal(sent.length, 1);
});

test("instructions that cannot be written cost only the sessions that need them", async (t) => {
  const { root, run, sent, state } = workspace(t, (dir) => [
    crew("ada", { cwd: join(dir, "ada") }, { conversation: id(1) }),
    crew("ops", { cwd: join(dir, "ops") }, { conversation: id(2) }),
  ]);
  await run(start);
  sent.length = 0;
  // A directory in place of the file cannot be read.
  const unreadable = join(root, "ops.md");
  mkdirSync(unreadable);
  state.appInstructions = { ops: unreadable };
  const { code, report } = await run(instruct, "--all");
  assert.equal(code, 1);
  const [ada, ops] = report.sessions;
  assert.equal(ada.startupMessage.state, "sent");
  assert.equal(ops.instructions, null);
  assert.match(ops.startupMessage.reason, /App instructions unreadable: .*ops\.md/);
  assert.deepEqual(codes(report), ["instructions-not-sent"]);
});
