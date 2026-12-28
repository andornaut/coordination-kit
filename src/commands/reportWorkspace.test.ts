// Every command says which workspace it is about: the folder in the JSON of its report, and the name of the
// workspace or of the project in its text.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_OK, EXIT_REFUSED, type Io } from "../core/cli/io.ts";
import { titled, workspaceName } from "../core/cli/text.ts";
import { runCli } from "../testCli.ts";
import { commit, git, IDS, kitFixture } from "../work/testLive.ts";
import { located } from "./args.ts";
import { ruleOf } from "./commandWorkspace.ts";
import { wakeNextWith } from "./harness/next.ts";
import { type Command, commandOf, COMMANDS } from "./spec.ts";

/** The commands that this test does not run, each with the test that checks its report. */
const ELSEWHERE: Readonly<Partial<Record<Command, string>>> = {
  "session end": "tests/contract/cases/role-add-vibe.test.ts",
  "session observe": "src/commands/launch/sessions.test.ts",
  "wake next": "none: it has a format of its own",
  "work review": "src/work/review.test.ts",
  "work sync": "src/commands/workJournal.test.ts",
};

/** The ID of no message. */
const MISSING = "00000000-0000-4000-8000-0000000000f3";

type Run = readonly [argv: readonly string[], env?: NodeJS.ProcessEnv];

const SESSION = { CLAUDE_CODE_SESSION_ID: IDS.kit };

/** One run of every command, each of which follows from those before it. */
const RUNS: readonly Run[] = [
  [["init"]],
  [["status"]],
  [["check"]],
  [["project", "add", "EXTRA"]],
  [["role", "add", "extra/one"]],
  [["role", "add", "extra/two"]],
  [["role", "rename", "extra/two", "extra/three"]],
  [["role", "remove", "extra/three"]],
  [["project", "rename", "extra", "other"]],
  [["project", "remove", "other"]],
  [["session", "list"]],
  [["session", "join"], SESSION],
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
  [["msg", "list"], SESSION],
  [["question", "open", "first", "--title", "Which?"], SESSION],
  [["question", "open", "second", "--title", "Which?"], SESSION],
  [["question", "answer", "first", "--text", "Blue"]],
  [["question", "cancel", "second", "--reason", "Settled."]],
  [["question", "list"]],
  [["work", "list"]],
  [["work", "new", "sample-kit:", "--title", "New", "--scope", "Do it."]],
  [["work", "show", "sample-kit:sk-0001"]],
  [["work", "take", "sample-kit:sk-0001"], SESSION],
  [["work", "block", "sample-kit:sk-0001", "--reason", "Waits."], SESSION],
  [["work", "unblock", "sample-kit:sk-0001"], SESSION],
  [["work", "history", "sample-kit:sk-0001"]],
  [["work", "drop", "sample-kit:sk-0001"], SESSION],
  [["work", "close", "sample-kit:sk-0003"], SESSION],
  [["summary", "start", "sample-kit", "--limit", "1"]],
  [["summary", "close", "sample-kit"]],
  [["store", "verify"]],
  [["store", "prune"]],
  [["wake", "pause"]],
  [["wake", "resume"]],
  [["session", "remove"], SESSION],
];

/** A workspace of several projects, and a runner that puts the paths and the last message into the words. */
function setup() {
  const fixture = kitFixture();
  const root = realpathSync(fixture.root);
  const extra = join(fixture.base, "extra");
  mkdirSync(extra);
  git(extra, "init", "-q", "-b", "main");
  commit(extra, "Start", { "README.md": "Extra\n" });
  let message = MISSING;
  const run = async ([argv, env]: Run, ...options: string[]) => {
    const words = argv.map((word) => ({ EXTRA: extra, MESSAGE: message })[word] ?? word);
    const result = await runCli(root, { HOME: fixture.base, PATH: process.env.PATH, ...env }, [
      ...options,
      ...words,
    ]);
    message = /(?:"id":"|Sent message )([0-9a-f-]{36})/u.exec(result.out)?.[1] ?? message;
    return result;
  };
  return { root, run };
}

const commandsOf = (runs: readonly Run[]) => runs.map(([argv]) => commandOf(argv)!.command);

it("runs every command that has a workspace", () => {
  const expected = COMMANDS.filter(
    (command) =>
      command === "init" || (ruleOf(command) !== "any" && ELSEWHERE[command] === undefined),
  );
  expect([...new Set(commandsOf(RUNS))].sort()).toEqual([...expected].sort());
});

it("names the workspace in the JSON of every command that has one", async () => {
  const { root, run } = setup();
  for (const one of RUNS) {
    // eslint-disable-next-line no-await-in-loop -- each command follows from those before it
    const { err, json } = await run(one, "--format=json");
    expect([one, err, json?.workspace]).toEqual([one, err, root]);
    expect(Object.keys(json!).slice(0, 2)).toEqual(["schema", "workspace"]);
    expect(json).not.toHaveProperty("root");
  }
}, 60_000);

const HUB = "game-coordinator";

/** The commands about a whole workspace, whose first line names it. */
const WHOLE: readonly Command[] = [
  "check",
  "init",
  "msg history",
  "question list",
  "session list",
  "status",
  "store prune",
  "store verify",
  "wake pause",
  "wake resume",
];

/** Whether `text` names a project or the workspace, other than in a path. */
const names = (text: string) =>
  /(?<![\w.-])(?:game-coordinator|sample-game|sample-kit|extra|other)(?![\w.-])/u.test(
    text.replace(/(?<=^|[\s`])\/\S+/gmu, ""),
  );

describe("text", () => {
  it("names the workspace or the project of what a command did or found", async () => {
    const { run } = setup();
    for (const one of RUNS) {
      // eslint-disable-next-line no-await-in-loop -- each command follows from those before it
      const { out } = await run(one);
      const [first = ""] = out.split("\n");
      const named = WHOLE.includes(commandOf(one[0])!.command) ? first.includes(HUB) : names(out);
      expect([one, out, named]).toEqual([one, out, true]);
      // A work item is never a bare ID.
      expect(out.replace(/^For agents:[^]*/mu, "")).not.toMatch(/(?:Item|item|for|has) s[gk]-\d/u);
    }
  }, 60_000);

  it("names them when there is nothing", async () => {
    const { run } = setup();
    for (const [first, ...one] of [
      [`No events in ${HUB}`, "msg", "history"],
      ["No events in sample-kit", "msg", "history", "sample-kit"],
      [`No questions in ${HUB}`, "question", "list"],
      [`No pending questions in ${HUB}`, "question", "list", "--state", "pending"],
      ["No questions in sample-game/art", "question", "list", "sample-game/art"],
      [`No roles with a pi session in ${HUB}`, "session", "list", "--harness", "pi"],
      [`No sessions in ${HUB}`, "session", "stop", "--harness", "pi"],
      // The project at the root, whose name is that of the workspace, is named once.
      [`No work items in ${HUB}`, "work", "list"],
      [
        `No closed work items in ${HUB}`,
        "work",
        "list",
        "--all",
        "--state",
        "closed",
        "--since",
        "2099-01-01",
      ],
      [`No work items in ${HUB} matching "x9"`, "work", "list", "--all", "x9"],
      [
        "No closed work files of sample-game to summarize",
        "summary",
        "start",
        "sample-game",
        "--limit",
        "1",
      ],
      [`Verified no events of ${HUB}; the head is sequence 0`, "store", "verify"],
      ["No messages for sample-kit (claude)", "msg", "list"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const { err, out } = await run([one, one[1] === "list" && one[0] === "msg" ? SESSION : {}]);
      expect([one, err, out.split("\n")[0]]).toEqual([one, err, first]);
    }
  });

  it("names the workspace that was searched in a refusal, or says that all were", async () => {
    const { root, run } = setup();
    for (const [searched, ...one] of [
      ["every known workspace", "status", "nope"],
      ["no known workspace has it", "msg", "show", MISSING],
      ["every known workspace", "msg", "send", "--to", "nope", "--body", "x"],
      ["no known workspace has it", "question", "cancel", "nope", "--reason", "x"],
      [HUB, "status", "sample-game/nope"],
      [HUB, "--workspace", root, "status", "nope"],
      [HUB, "--workspace", root, "msg", "show", MISSING],
      [HUB, "work", "show", "sample-kit:sk-0099"],
      [HUB, "session", "remove"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await run([one]);
      expect(code).toBe(EXIT_REFUSED);
      expect(err).toMatch(
        new RegExp(`^coordination-kit: ${searched}: [^\\n]+ \\([a-z-]+\\)\\n$`, "u"),
      );
    }

    // Every command names it when it cannot read the workspace.
    writeFileSync(join(root, "coordination-kit.json"), "{");
    const others: readonly Run[] = [
      [["session", "end", "sample-kit"]],
      [["session", "observe", "--pane", "%7"]],
      [["work", "review", "sample-kit:sk-0001"]],
      [["work", "sync", "sample-kit"]],
    ];
    for (const one of [...RUNS, ...others]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await run(one);
      expect(code).not.toBe(EXIT_OK);
      expect([one, err]).toEqual([one, expect.stringContaining(`: ${HUB}: `)]);
    }
    // Only the stdout of this one has a fixed format.
    let failure = "";
    const next = wakeNextWith({ input: () => '{"event":"model","id":"x"}' });
    const io = {
      cwd: root,
      env: {},
      err: (text: string) => (failure += text),
      out: () => undefined,
    };
    const client = ["--harness", "claude", "--conversation", IDS.kit, "--client", "1"];
    expect(await next({ ...io, workspace: root }, root, client)).not.toBe(EXIT_OK);
    expect(failure).toContain(`coordination-kit: ${HUB}: `);
    const all = [...commandsOf([...RUNS, ...others]), "wake next"];
    expect(
      COMMANDS.filter((command) => ruleOf(command) !== "any" && !all.includes(command)),
    ).toEqual([]);
  }, 60_000);

  it("leaves the workspace out of a refusal only when that has its path", () => {
    const io = { workspace: "/w/project" } as Io;
    for (const [message, text] of [
      ["there is no project nope", "project: there is no project nope"],
      ["/w/project-2/x: unreadable", "project: /w/project-2/x: unreadable"],
      ["/w/project/x: unreadable", "/w/project/x: unreadable"],
      ["unreadable: /w/project", "unreadable: /w/project"],
    ] as const) {
      expect(located(io, message)).toBe(text);
      expect(located({ ...io, format: "json" }, message)).toBe(text);
    }
  });

  it("escapes the name of a folder on one line", () => {
    const workspace = "/w/a\nb\u001b[2K";
    expect(titled("Status", workspaceName({ workspace }), "of")).toBe("Status of a b\\x1b[2K");
    expect(located({ workspace } as Io, "no")).toBe("a b\\x1b[2K: no");
  });
});
