import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_OK, EXIT_USAGE } from "../core/cli/io.ts";
import type { CommandSpec } from "../core/cli/usage.ts";
import { rememberWorkspace, workspaceRoots } from "../core/configuration/findWorkspace.ts";
import { holdLock } from "../core/files/lock.ts";
import { scratchDirectory } from "../core/testFixtures.ts";
import { cliAt, runCli } from "../testCli.ts";
import { commit, git, IDS, kitFixture, workFile } from "../work/testLive.ts";
import { positionalsOf, sourceOf, typedRoot } from "./completion.ts";
import { BASH_SCRIPT } from "./completionScript.ts";
import { type Command, COMMANDS, GLOBAL_OPTIONS, SPECS, valueOf } from "./spec.ts";

/** What completes the last of `words` in `cwd`; nothing may print on stderr. */
async function suggest(
  cwd: string,
  words: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<string[]> {
  const { code, err, out } = await runCli(cwd, { PATH: process.env.PATH, ...env }, [
    "completion",
    "suggest",
    "--",
    ...words,
  ]);
  expect({ code, err }).toEqual({ code: EXIT_OK, err: "" });
  return out.split("\n").slice(0, -1);
}

/** Another recorded workspace, of the project `other-game` with two roles. */
function otherWorkspace(): string {
  const root = scratchDirectory("other-workspace-");
  git(root, "init", "-q", "-b", "main");
  commit(root, "Start", {
    "coordination-kit.json": JSON.stringify({
      projects: {
        "other-game": {
          defaultRole: "tech",
          name: "Other",
          path: ".",
          roles: ["art", "tech"],
          short: "og",
        },
      },
      schema: 4,
    }),
    "docs/work/og-0001.md": workFile("og-0001", "Tech item", "approved", { role: "tech" }),
    "docs/work/og-0002.md": workFile("og-0002", "Art item", "approved", { role: "art" }),
  });
  rememberWorkspace(root);
  return root;
}

const OWN = [
  "game-coordinator",
  "sample-game",
  "sample-game/art",
  "sample-game/tech",
  "sample-kit",
];
const OTHER = ["other-game", "other-game/art", "other-game/tech"];
const sorted = async (lines: Promise<string[]>) => (await lines).sort();

describe("completion suggest", () => {
  it("decides what each placeholder of every command takes", () => {
    const undecided = COMMANDS.flatMap((command: Command) => {
      const spec: CommandSpec = SPECS[command];
      const options = Object.entries(spec.options)
        .filter(([name, { type }]) => name !== "id" && type === "string")
        .map(([name]) => valueOf(spec, name));
      return [...spec.forms.flatMap(positionalsOf), ...options]
        .filter((placeholder) => sourceOf(command, placeholder) === undefined)
        .map((placeholder) => `${command}: ${placeholder}`);
    });
    expect(undecided).toEqual([]);
    expect(sourceOf("work list", "NO_SUCH")).toBeUndefined();
  });

  it("knows the global options that help prints", async () => {
    const { out } = await runCli("/nonexistent", {}, ["--help"]);
    const listed = out.split("Global options")[1]!.matchAll(/^ {2}(?:-h, )?--([a-z]+)/gmu);
    expect([...listed].map(([, name]) => name).sort()).toEqual(Object.keys(GLOBAL_OPTIONS).sort());
  });

  it("completes topics, verbs and help, without the commands that nobody types", async () => {
    const nowhere = scratchDirectory("nowhere-");
    const first = await suggest(nowhere, [""]);
    expect(first).toEqual(expect.arrayContaining(["init", "work", "completion", "help"]));
    expect(first).not.toContain("harness");
    expect(await suggest(nowhere, ["s"])).toEqual([
      "status",
      "session",
      "summary",
      "store",
      "service",
    ]);
    expect(await suggest(nowhere, ["completion", ""])).toEqual(["bash"]);
    expect(await suggest(nowhere, ["session", "e"])).toEqual([]);
    expect(await suggest(nowhere, ["help", "question", "a"])).toEqual(["answer"]);
    expect(await suggest(nowhere, ["nope", ""])).toEqual([]);
    expect(await suggest(nowhere, [])).toEqual(first);
  });

  it("completes the options of the forms that fit, less those given", async () => {
    const nowhere = scratchDirectory("nowhere-");
    const options = (...words: string[]) => suggest(nowhere, [...words, "--"]);
    const globals = Object.keys(GLOBAL_OPTIONS).map((name) => `--${name}`);
    expect(await options("work", "take", "ck-0001", "--reassign")).toEqual([
      "--parent",
      "--harness",
      ...globals,
    ]);
    // --body excludes --body-file, and --link repeats.
    const send = await options("msg", "send", "--body", "x", "--link=a:b", "--format", "json");
    expect(send).toEqual(expect.arrayContaining(["--link", "--to"]));
    for (const given of ["--body", "--body-file", "--format"]) {
      expect(send).not.toContain(given);
    }
    // A form with --all takes no --harness.
    expect(await options("session", "stop", "--all")).toEqual(["--now", ...globals]);
    // A command without a positional argument shows its options at once, and none follow `--`.
    expect(await suggest(nowhere, ["msg", "list", ""])).toEqual(["--peek"]);
    expect(await suggest(nowhere, ["msg", "list", "--", "-"])).toEqual([]);
  });

  it.each([
    [
      ["session", "stop", "--harness", "c"],
      ["claude", "codex"],
    ],
    [
      ["session", "stop", "--harness=c"],
      ["--harness=claude", "--harness=codex"],
    ],
    [["session", "start", "--effort", "x"], ["xhigh"]],
    [["question", "list", "--state", "a"], ["answered"]],
    [
      ["work", "list", "--state", ""],
      ["open", "closed"],
    ],
    [
      ["status", "--format", ""],
      ["text", "json"],
    ],
    [["--format=j"], ["--format=json"]],
    [
      ["instructions", "show", "s"],
      ["setup", "status"],
    ],
    [
      ["harness", "extension", ""],
      ["pi", "pi-roam"],
    ],
    [["msg", "send", "--body-file", "a"], ["<FILE>"]],
    [["question", "answer", "q-1", "--text-file", ""], ["<FILE>"]],
    [["work", "new", "--scope-file", ""], ["<FILE>"]],
    [["--workspace", ""], ["<FILE>"]],
    [["project", "add", ""], ["<FILE>"]],
    [["msg", "send", "--body", ""], []],
    [
      ["question", "open", ""],
      ["--text", "--text-file", "--work", "--option"],
    ],
  ])("completes the fixed values and files of %j", async (words, expected) => {
    expect(await suggest(scratchDirectory("nowhere-"), words)).toEqual(expected);
  });

  it("completes addresses and projects of every workspace where the command takes them", async () => {
    const { kit, root } = kitFixture();
    otherWorkspace();
    rememberWorkspace(root);
    const all = [...OWN, ...OTHER].sort();
    expect(await sorted(suggest(root, ["status", ""]))).toEqual(all);
    expect(await sorted(suggest(root, ["msg", "send", "--to", ""]))).toEqual(all);
    expect(await sorted(suggest(scratchDirectory("nowhere-"), ["status", ""]))).toEqual(all);
    // The first argument selects the workspace for the others, without itself.
    expect(await sorted(suggest(root, ["status", "other-game", ""]))).toEqual(OTHER.slice(1));
    expect(await sorted(suggest(root, ["status", "sample-kit", ""]))).toEqual(OWN.slice(0, -1));
    const owner = ["work", "block", "other-game:og-0001", "--owner", ""];
    expect(await sorted(suggest(root, owner))).toEqual(OTHER);
    // A declared sender is of the own workspace, and so is what it sends to.
    expect(await sorted(suggest(root, ["msg", "send", "--from", ""]))).toEqual(OWN);
    const from = ["msg", "send", "--from", "sample-kit", "--to", ""];
    expect(await sorted(suggest(root, from))).toEqual(OWN);
    // So does a message with a link to a work item, whatever other links follow.
    const linked = ["--link", "work:sample-kit:sk-0001", "--link", "question:q-1", "--to", ""];
    expect(await sorted(suggest(root, ["msg", "send", ...linked]))).toEqual(OWN);
    // A given root limits them, also one among the words.
    expect(await sorted(suggest(kit, ["--workspace", root, "status", ""]))).toEqual(OWN);
    const given = suggest(kit, ["status", ""], { COORDINATION_KIT_WORKSPACE: root });
    expect(await sorted(given)).toEqual(OWN);

    expect(await sorted(suggest(root, ["check", ""]))).toEqual([
      "game-coordinator",
      "other-game",
      "sample-game",
      "sample-kit",
    ]);
    expect(await suggest(root, ["role", "remove", "sample-"])).toEqual([
      "sample-game/art",
      "sample-game/tech",
    ]);
    expect(await suggest(root, ["role", "add", "o"])).toEqual(["other-game/"]);
    expect(await suggest(root, ["work", "new", "o"])).toEqual(["other-game:"]);
  });

  it("completes open items, and those of another workspace once its project is named", async () => {
    const { kit, root } = kitFixture();
    otherWorkspace();
    const game = ["sample-game:sg-0001", "sample-game:sg-0002", "sample-game:sg-0003"];
    expect(await sorted(suggest(root, ["work", "show", ""]))).toEqual([
      "other-game:",
      ...game,
      "sample-kit:sk-0001",
      "sample-kit:sk-0002",
    ]);
    rememberWorkspace(root);
    const inKit = (...words: string[]) =>
      sorted(suggest(kit, words, { COORDINATION_KIT_WORKSPACE: root }));
    expect(await inKit("work", "show", "")).toEqual([...game, "sk-0001", "sk-0002"]);
    expect(await inKit("work", "show", "sample-kit:")).toEqual([
      "sample-kit:sk-0001",
      "sample-kit:sk-0002",
    ]);
    expect(await inKit("work", "show", "other-game:")).toEqual([]);
    const items = ["other-game:og-0001", "other-game:og-0002"];
    expect(await suggest(root, ["work", "show", "other-game:"])).toEqual(items);
    const link = ["msg", "send", "--link"];
    expect(await suggest(root, [...link, ""])).toEqual(["work:", "question:"]);
    expect(await suggest(root, [...link, "work:sample-kit:"])).toEqual([
      "work:sample-kit:sk-0001",
      "work:sample-kit:sk-0002",
    ]);
    // These take no item of another workspace.
    expect(await suggest(root, [...link, "work:other-game:"])).toEqual([]);
    expect(await suggest(root, ["msg", "send", "--to", "other-game:"])).toEqual([]);
    expect(await suggest(root, ["question", "open", "--work", "o"])).toEqual([]);
    expect(await suggest(root, ["msg", "send", "--to=sample-kit:"])).toEqual([
      "--to=sample-kit:sk-0001",
      "--to=sample-kit:sk-0002",
    ]);
    expect(await suggest(root, ["work", "sync", "--resolve", "sample-kit:sk-0001"])).toEqual([
      "sample-kit:sk-0001=local",
      "sample-kit:sk-0001=published",
    ]);
  });

  it("completes another argument only where the form takes one", async () => {
    const { root } = kitFixture();
    rememberWorkspace(root);
    expect(await suggest(root, ["work", "show", "sample-kit:sk-0001", ""])).toEqual([]);
    expect(await suggest(root, ["work", "show", "sample-kit:sk-0001", "s"])).toEqual([]);
    const take = ["work", "take", "sample-kit:sk-0001", ""];
    expect(await suggest(root, take)).toEqual(["--parent", "--harness", "--reassign"]);
    expect(await suggest(root, ["project", "rename", "sample-kit", ""])).toEqual([]);
    // An option of another form takes no value.
    expect(await suggest(root, ["session", "stop", "--all", "--harness=c"])).toEqual([]);
    expect(await suggest(root, ["session", "stop", "--all", "--harness", "c"])).toEqual([]);
    // Nor does one that is given already or excluded by another.
    expect(await suggest(root, ["--format", "json", "status", "--format=t"])).toEqual([]);
    expect(await suggest(root, ["msg", "send", "--body", "x", "--body-file", ""])).toEqual([]);
    expect(await suggest(root, ["msg", "send", "--link", "a:b", "--link", "w"])).toEqual(["work:"]);
    // ADDRESS... repeats, except in a form with --task or --work.
    const start = ["session", "start", "sample-kit"];
    expect(await suggest(root, [...start, "sample-game/"])).toEqual([
      "sample-game/art",
      "sample-game/tech",
    ]);
    const task = [...start, "--harness", "claude", "--task", "Look."];
    expect(await suggest(root, [...task, "s"])).toEqual([]);
    expect(await suggest(root, [...task, ""])).toEqual(["--model", "--effort", "--trust"]);
  });

  it("completes the items that a one-off session of the role can have", async () => {
    const { root } = kitFixture();
    otherWorkspace();
    const start = (address: string, word = "") =>
      suggest(root, ["session", "start", address, "--harness", "claude", "--work", word]);
    expect(await start("sample-game/art")).toEqual(["sg-0002", "sg-0003"]);
    expect(await start("sample-game")).toEqual(["sg-0001"]);
    expect(await start("other-game/art")).toEqual(["og-0002"]);
    expect(await start("sample-kit", "sample-kit:")).toEqual([
      "sample-kit:sk-0001",
      "sample-kit:sk-0002",
    ]);
    expect(await start("nobody")).toEqual([]);
  });

  it("completes the items that work close can still close, or the open ones without a store", async () => {
    const { kit, root } = kitFixture();
    const env = {
      CLAUDE_CODE_SESSION_ID: IDS.kit,
      HOME: "/nonexistent/fixture",
      PATH: process.env.PATH,
    };
    const at = (...words: string[]) =>
      suggest(kit, words, { ...env, COORDINATION_KIT_WORKSPACE: root });
    expect((await cliAt(root, root, env)("work", "take", "sample-kit:sk-0001")).code).toBe(EXIT_OK);
    commit(kit, "Finish", { "docs/work/sk-0001.md": workFile("sk-0001", "Item", "done") });
    // The fixture's sk-0003 is done without a record.
    expect(await at("work", "close", "sk")).toEqual(["sk-0001", "sk-0002"]);
    expect(await at("work", "close", "sample-kit:")).toEqual([
      "sample-kit:sk-0001",
      "sample-kit:sk-0002",
    ]);
    expect(await at("work", "show", "sk")).toEqual(["sk-0002"]);
    const lock = holdLock(join(root, ".coordination-kit/coordination/writer.lock"));
    expect(await at("work", "close", "sk")).toEqual(["sk-0002"]);
    lock.release();
    const batches = join(root, ".coordination-kit/coordination/journal/batches");
    writeFileSync(join(batches, readdirSync(batches)[0]!), "{");
    expect(await at("work", "close", "sk")).toEqual(["sk-0002"]);
  });

  it("completes open messages and pending questions, and records nothing", async () => {
    const { root } = kitFixture();
    const env = {
      CLAUDE_CODE_SESSION_ID: IDS.kit,
      HOME: "/nonexistent/fixture",
      PATH: process.env.PATH,
    };
    const cli = cliAt(root, root, env);
    const send = async (body: string) => {
      const { err, json } = await cli("msg", "send", "--to", "sample-kit", "--body", body);
      expect(err).toBe("");
      return (json!.message as { id: string }).id;
    };
    const [open, closed] = [await send("One"), await send("Two")];
    await cli("msg", "close", closed);
    await cli("question", "open", "first", "--text", "Which?");
    await cli("question", "open", "second", "--text", "Which?");
    await cli("question", "cancel", "first", "--reason", "Settled.");
    const batches = join(root, ".coordination-kit/coordination/journal/batches");
    const before = readdirSync(batches);
    expect(await suggest(root, ["msg", "close", ""], env)).toEqual([open]);
    expect(await suggest(root, ["msg", "show", ""], env)).toEqual([open]);
    expect(await suggest(root, ["msg", "close", open, ""], env)).toEqual([]);
    expect(await suggest(root, ["question", "answer", ""], env)).toEqual(["second"]);
    expect(await suggest(root, ["question", "cancel", "f"], env)).toEqual([]);
    expect(readdirSync(batches)).toEqual(before);

    // Outside a workspace, an ID can be of any.
    rememberWorkspace(root);
    const nowhere = scratchDirectory("nowhere-");
    expect(await suggest(nowhere, ["msg", "close", ""])).toEqual([open]);
    expect(await suggest(nowhere, ["question", "answer", ""])).toEqual(["second"]);
    expect(await suggest(nowhere, ["work", "take", "sample-k"])).toEqual(["sample-kit:"]);

    // A journal that this version cannot read.
    const [batch] = before;
    writeFileSync(
      join(batches, batch!),
      readFileSync(join(batches, batch!), "utf8").replace("2", "9"),
    );
    expect(await suggest(root, ["msg", "close", ""], env)).toEqual([]);
  });

  it("records no use of a workspace, and leaves out only one that it cannot read", async () => {
    const { root } = kitFixture();
    const other = otherWorkspace();
    expect(await sorted(suggest(root, ["status", ""]))).toEqual([...OWN, ...OTHER].sort());
    expect(workspaceRoots()).not.toContain(root);
    writeFileSync(join(other, "coordination-kit.json"), "{");
    expect(await sorted(suggest(root, ["status", ""]))).toEqual(OWN);
    writeFileSync(join(root, "coordination-kit.json"), "{");
    expect(await suggest(root, ["status", ""])).toEqual([]);
  });

  it("refuses options of its own", async () => {
    const { code } = await runCli("/nonexistent", {}, ["completion", "suggest", "--work"]);
    expect(code).toBe(EXIT_USAGE);
  });
});

/**
 * The COMPREPLY for `words`, split as bash splits `line`, of a kit that prints `output` and exits
 * with `code`, and the arguments that it got. `before` runs first in the shell.
 */
function complete(
  line: string,
  words: readonly string[],
  output: string,
  { before = "", code = 0, cwd = scratchDirectory("shell-"), point = line.length } = {},
): { readonly args: string[]; readonly reply: string[] } {
  const folder = scratchDirectory("kit-");
  const kit = join(folder, "coordination-kit");
  writeFileSync(join(folder, "completion"), BASH_SCRIPT);
  writeFileSync(join(folder, "output"), output);
  writeFileSync(
    kit,
    `#!/bin/sh\nprintf '%s\\n' "$@" >"${folder}/args"\ncat "${folder}/output"\n` +
      `echo broken >&2\nexit ${code}\n`,
  );
  chmodSync(kit, 0o755);
  const shell = `set -u
    ${before}
    source "$1/completion"
    kit=$1/coordination-kit COMP_LINE=$2 COMP_POINT=$3
    shift 3
    COMP_WORDS=("$@") COMP_CWORD=$(($# - 1))
    _coordination_kit "$kit" "" ""
    [ "\${#COMPREPLY[@]}" = 0 ] || printf '[%s]\\n' "\${COMPREPLY[@]}"
compgen -A variable | grep -Ex 'words|word|rest|typed|head|line|output|i'
    true`;
  const reply = execFileSync(
    "bash",
    ["--norc", "-c", `{ ${shell}\n} 2>&1`, "bash", folder, line, String(point), ...words],
    { cwd, encoding: "utf8" },
  );
  const args = readFileSync(join(folder, "args"), "utf8").split("\n").slice(0, -1);
  expect(args.slice(0, 3)).toEqual(["completion", "suggest", "--"]);
  return { args: args.slice(3), reply: reply.split("\n").slice(0, -1) };
}

it.each([
  ['"/O\'Brien x/$HOME"', "/O'Brien x/$HOME"],
  ["/two\\ words", "/two words"],
  [`'/a\\b "c"'`, '/a\\b "c"'],
  ['"/a\\"b\\n"/c', '/a"b\\n/c'],
])("reads the finished word %s as bash does", (typed, path) => {
  expect(typedRoot(["completion", "suggest", "--", "--workspace", typed, "status", ""])).toBe(path);
});

it("completes a quoted value, and -h", async () => {
  const cwd = scratchDirectory("nowhere-");
  expect(await suggest(cwd, ["status", "--format", '"j'])).toEqual(["json"]);
  expect(await suggest(cwd, ["status", '--format="j'])).toEqual(["--format=json"]);
  expect(await suggest(cwd, ["status", "-h"])).toEqual(["-h"]);
});

it("takes words without --, as its help shows", async () => {
  const cwd = scratchDirectory("nowhere-");
  const { out } = await runCli(cwd, {}, ["completion", "suggest", "work", "sh"]);
  expect(out).toBe("show\n");
});

describe("the script of completion bash", () => {
  it("prints anywhere and names no command", async () => {
    const { code, err, out } = await runCli("/nonexistent", {}, ["completion", "bash"]);
    expect({ code, err, out }).toEqual({ code: EXIT_OK, err: "", out: BASH_SCRIPT });
    for (const topic of new Set(COMMANDS.map((command) => command.split(" ")[0]!))) {
      if (topic !== "completion") {
        expect(BASH_SCRIPT).not.toMatch(new RegExp(`(?<![-\\w])${topic}(?![-\\w])`, "u"));
      }
    }
  });

  it("ends a finished suggestion with a space, and passes an empty word", () => {
    expect(
      complete("coordination-kit role add ", ["coordination-kit", "role", "add", ""], "a/\nb\n"),
    ).toEqual({ args: ["role", "add", ""], reply: ["[a/]", "[b ]"] });
  });

  // bash splits a word at `:` and `=`, except the bash 3.2 of macOS, and replaces what follows them.
  it.each([
    ["work show p:c", ["work", "show", "p", ":", "c"], ["work", "show", "p:c"], "p:ck-1", "ck-1 "],
    ["work show p:c", ["work", "show", "p:c"], ["work", "show", "p:c"], "p:ck-1", "ck-1 "],
    ["work show p:", ["work", "show", "p", ":"], ["work", "show", "p:"], "p:ck-1", "ck-1 "],
    ["work show p:", ["work", "show", "p", ":", ""], ["work", "show", "p:"], "p:ck-1", "ck-1 "],
    ["x --state=o", ["x", "--state", "=", "o"], ["x", "--state=o"], "--state=open", "open "],
    ["x --state=", ["x", "--state", "=", ""], ["x", "--state="], "--state=open", "open "],
    ["x --to=p:c", ["x", "--to", "=", "p", ":", "c"], ["x", "--to=p:c"], "--to=p:ck-1", "ck-1 "],
    ["x p:a c", ["x", "p", ":", "a", "c"], ["x", "p:a", "c"], "cd", "cd "],
  ])("joins the words of %j split as %j", (line, words, args, output, reply) => {
    const typed = `coordination-kit ${line}`;
    expect(complete(typed, ["coordination-kit", ...words], `${output}\n`)).toEqual({
      args,
      reply: [`[${reply}]`],
    });
  });

  it("completes the part of a word before the cursor", () => {
    const line = "coordination-kit work";
    expect(
      complete(line, ["coordination-kit", "work"], "work\n", { point: line.length - 2 }),
    ).toEqual({
      args: ["wo"],
      reply: ["[work ]"],
    });
  });

  it("completes a value after an opening quote, which bash closes", () => {
    const words = ["coordination-kit", "--format", "=", '"j'];
    expect(complete('coordination-kit --format="j', words, "--format=json\n")).toEqual({
      args: ['--format="j'],
      reply: ["[json]"],
    });
  });

  it("completes file names where the kit asks for them", () => {
    const cwd = scratchDirectory("files-");
    mkdirSync(join(cwd, "notes"));
    writeFileSync(join(cwd, "note one.md"), "");
    // The bash of macOS has no compopt.
    const before = "type compopt >/dev/null 2>&1 || compopt() { :; }";
    const file = (line: string, words: string[]) =>
      complete(line, words, "<FILE>\n", { before, cwd }).reply.sort();
    const both = ["[note one.md]", "[notes]"];
    expect(file("coordination-kit x no", ["coordination-kit", "x", "no"])).toEqual(both);
    expect(file("coordination-kit x --f=no", ["coordination-kit", "x", "--f", "=", "no"])).toEqual(
      both,
    );
    expect(file('coordination-kit x "note o', ["coordination-kit", "x", '"note o'])).toEqual([
      "[note one.md]",
    ]);
    expect(file("coordination-kit x zz", ["coordination-kit", "x", "zz"])).toEqual([]);
    // A break inside the path stays on the line.
    mkdirSync(join(cwd, "a=b:c"));
    writeFileSync(join(cwd, "a=b:c", "report"), "");
    const broken = ["coordination-kit", "x", "a", "=", "b", ":", "c/r"];
    expect(file("coordination-kit x a=b:c/r", broken)).toEqual(["[c/report]"]);
    const quoted = ["coordination-kit", "x", "--f", "=", '"a=b:c/r'];
    expect(file('coordination-kit x --f="a=b:c/r', quoted)).toEqual(["[a=b:c/report]"]);
    // As in bash 3.2, which has no compopt.
    const old = (line: string, words: string[]) =>
      complete(line, words, "<FILE>\n", {
        before: "enable -n compopt 2>/dev/null",
        cwd,
      }).reply.sort();
    expect(old("coordination-kit x no", ["coordination-kit", "x", "no"])).toEqual([
      "[note\\ one.md ]",
      "[notes/]",
    ]);
    expect(old('coordination-kit x "note o', ["coordination-kit", "x", '"note o'])).toEqual([
      '["note one.md"]',
    ]);
    for (const name of ["risk$(id)", "risk`id`", 'risk"', "risk'", "risk\\n", "risk!1"]) {
      writeFileSync(join(cwd, name), "");
    }
    expect(old('coordination-kit x "ri', ["coordination-kit", "x", '"ri'])).toEqual([]);
    expect(old("coordination-kit x 'ri", ["coordination-kit", "x", "'ri"])).toEqual([]);
    expect(old("coordination-kit x risk$", ["coordination-kit", "x", "risk$"])).toEqual([
      "[risk\\$\\(id\\) ]",
    ]);
  });

  it.each([
    ["fails", "work\n", 1],
    ["prints nothing", "", 0],
  ])("suggests nothing and prints nothing when the kit %s", (_name, output, code) => {
    expect(
      complete("coordination-kit w", ["coordination-kit", "w"], output, { code }).reply,
    ).toEqual([]);
  });
});
