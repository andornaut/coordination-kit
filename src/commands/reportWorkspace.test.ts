// Every command names the folder of its workspace in the JSON of its report.
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { runCli } from "../testCli.ts";
import { commit, git, IDS, kitFixture } from "../work/testLive.ts";
import { ruleOf } from "./commandWorkspace.ts";
import { type Command, commandOf, COMMANDS } from "./spec.ts";

/** The commands that this test does not run, each with the test that checks its `workspace`. */
const ELSEWHERE: Readonly<Partial<Record<Command, string>>> = {
  "session end": "tests/contract/cases/role-add-vibe.test.ts",
  "session observe": "src/commands/launch/sessions.test.ts",
  "wake next": "none: it has a format of its own",
  "work review": "src/work/review.test.ts",
  "work sync": "src/commands/workJournal.test.ts",
};

it("names the workspace in the JSON of every command that has one", async () => {
  const fixture = kitFixture();
  const root = realpathSync(fixture.root);
  const extra = join(fixture.base, "extra");
  mkdirSync(extra);
  git(extra, "init", "-q", "-b", "main");
  commit(extra, "Start", { "README.md": "Extra\n" });
  const session = { CLAUDE_CODE_SESSION_ID: IDS.kit };
  const run = new Set<Command>();
  let message = "";
  for (const [argv, env] of [
    [["init"]],
    [["status"]],
    [["check"]],
    [["project", "add", extra]],
    [["role", "add", "extra/one"]],
    [["role", "add", "extra/two"]],
    [["role", "rename", "extra/two", "extra/three"]],
    [["role", "remove", "extra/three"]],
    [["project", "rename", "extra", "other"]],
    [["project", "remove", "other"]],
    [["session", "list"]],
    [["session", "join"], session],
    [["session", "lead", "sample-kit", "--harness", "claude"]],
    [["session", "start", "sample-kit"]],
    [["session", "stop", "sample-kit"]],
    [["session", "restart", "sample-kit"]],
    [["session", "regroup", "sample-kit"]],
    [["session", "instruct", "sample-kit"]],
    [["msg", "send", "--to", "sample-kit", "--body", "Ready."]],
    [["msg", "show", "MESSAGE"]],
    [["msg", "close", "MESSAGE"]],
    [["msg", "history"]],
    [["msg", "list"], session],
    [["question", "open", "first", "--title", "Which?"], session],
    [["question", "open", "second", "--title", "Which?"], session],
    [["question", "answer", "first", "--text", "Blue"]],
    [["question", "cancel", "second", "--reason", "Settled."]],
    [["question", "list"]],
    [["work", "list"]],
    [["work", "new", "sample-kit:", "--title", "New", "--scope", "Do it."]],
    [["work", "show", "sample-kit:sk-0001"]],
    [["work", "take", "sample-kit:sk-0001"], session],
    [["work", "block", "sample-kit:sk-0001", "--reason", "Waits."], session],
    [["work", "unblock", "sample-kit:sk-0001"], session],
    [["work", "history", "sample-kit:sk-0001"]],
    [["work", "drop", "sample-kit:sk-0001"], session],
    [["work", "close", "sample-kit:sk-0003"], session],
    [["summary", "start", "sample-kit", "--limit", "1"]],
    [["summary", "close", "sample-kit"]],
    [["store", "verify"]],
    [["store", "prune"]],
    [["wake", "pause"]],
    [["wake", "resume"]],
    [["session", "remove"], session],
  ] as [string[], NodeJS.ProcessEnv?][]) {
    const words = argv.map((word) => (word === "MESSAGE" ? message : word));
    // eslint-disable-next-line no-await-in-loop -- each command follows from those before it
    const { err, json } = await runCli(
      root,
      { HOME: fixture.base, PATH: process.env.PATH, ...env },
      ["--format=json", ...words],
    );
    expect([argv, err, json?.workspace]).toEqual([argv, err, root]);
    expect(Object.keys(json!).slice(0, 2)).toEqual(["schema", "workspace"]);
    expect(json).not.toHaveProperty("root");
    message = (json!.message as { id?: string } | undefined)?.id ?? message;
    run.add(commandOf(argv)!.command);
  }
  const expected = COMMANDS.filter(
    (command) =>
      command === "init" || (ruleOf(command) !== "any" && ELSEWHERE[command] === undefined),
  );
  expect([...run].sort()).toEqual([...expected].sort());
}, 60_000);
