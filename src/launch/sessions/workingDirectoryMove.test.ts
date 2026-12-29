// A Claude session that launches in the workspace root and moves to its working directory, through
// the real commands with a simulated tmux and process table.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { loadLayout } from "../../core/configuration/layout.ts";
import { writeUserConfig } from "../../core/testFixtures.ts";
import { checkSessions } from "../check.ts";
import { trustSelection } from "../panes/prompt.ts";
import { reported } from "../report.ts";
import { observeStatus } from "../status.ts";
import { command } from "../testing/command.ts";
import { coordinationKit, type FixtureState, role } from "../testing/coordinationKit.ts";
import { CHANNELS_DIALOG } from "../testing/fakeClaude.ts";
import { installKit } from "../testing/installedKit.ts";
import { writeSettings } from "../testing/settings.ts";
import type { Pane, Ports, ProcessInfo } from "../types.ts";
import { runInstruct } from "./instruct.ts";
import { runRegroup } from "./regroup.ts";
import { runStart } from "./start.ts";

/** What `check` reports about the sessions. */
const check = command(async (ports, { root }) =>
  reported(1, checkSessions(ports, ports.coordination.sessionList(), loadLayout(root).config)),
);
const regroup = command(runRegroup);
const instruct = command(runInstruct);
const readStatus = command(observeStatus);
/** start for the Claude sessions of the roles in ARGV. */
const start = command(runStart, "--harness", "claude");

/** The literal text that a guarded send types, or the name of its key. */
const typedKeys = (args: string[]): string => {
  const command = args.at(-1)!;
  return / -l "(.*)" ;/.exec(command)?.[1] ?? / (\w+) ;/.exec(command)![1]!;
};

const id = "12345678-1234-1234-1234-123456789abc";

/**
 * The captured trust dialog NAME for DIRECTORY, with the option that accepts it highlighted for
 * YES.
 */
const trustDialog = (name: "move" | "trust", directory: string, yes = false): string => {
  const text = readFileSync(
    new URL(`../testing/dialogs/claude-${name}.txt`, import.meta.url),
    "utf8",
  ).replace(/\/workspace\/\w+/, directory);
  return yes ? text.replace("❯ No", "  No").replace("  Yes", "❯ Yes") : text;
};

/** Claude's prompt as `capture-pane -e -p` prints it, holding TEXT, between its rules. */
const promptOf = (text = "") => `────\n\u001b[39m❯\u00a0${text}\n────\n  ? for shortcuts`;

/**
 * `moves` is whether a submitted `/cd` works, and `exits` whether the frontend exits once the
 * channel dialog is confirmed.
 */
function workspace(t: TestContext, { exits = false, moves = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "working-directory-move-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const root = join(dir, "workspace");
  const cwd = join(dir, "project");
  mkdirSync(root);
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  installKit(root);
  const configure = (remoteControl: boolean) =>
    writeSettings(root, { tmuxSessionSuffix: "fixture", harnesses: { claude: { remoteControl } } });
  configure(false);
  const state: FixtureState = {
    root,
    revision: 1,
    roles: [role("project", { cwd }, { harness: "claude", conversation: id })],
  };
  const world = {
    moves,
    exits,
    confirmed: false,
    now: 0,
    screen: "Welcome back",
    /** Shown instead of the prompt. */
    dialog: null as string | null,
    /** What the prompt holds, in capture-pane form. */
    prompt: "",
    copyMode: false,
    /** When `/cd` was submitted. */
    submitted: 0,
    /** The directories that Claude asks about. */
    untrusted: [] as string[],
    /** The trust dialog that shows. */
    question: null as { name: "move" | "trust"; directory: string; yes: boolean } | null,
    /** Whether the dialog lists what the directory's settings run. */
    listsSettings: false,
    /** The keys that the dialog loses, because Claude draws it again. */
    lost: [] as string[],
    /** Whether Down changes the highlighted option. */
    selects: true,
  };
  const shown = () => {
    const { question } = world;
    const listed = "Learn more\n This folder configures hooks that run commands";
    return question
      ? `Welcome back\n${trustDialog(question.name, question.directory, question.yes)}\n\n`.replace(
          "Learn more",
          world.listsSettings ? listed : "Learn more",
        )
      : world.confirmed
        ? [world.screen, world.dialog ?? promptOf(world.prompt)].join("\n")
        : CHANNELS_DIALOG;
  };
  const process: ProcessInfo = {
    pid: 42,
    harness: "claude",
    conversation: id,
    mode: "auto",
    cwd: root,
  };
  const pane: Pane = {
    pane: "%1",
    tmuxSession: "claude-fixture",
    window: "project",
    name: "project",
    harness: "claude",
    conversation: id,
    frontends: [process],
  };
  let running = false;
  const tmuxCalls: string[][] = [];
  const sent: { cwd: string | undefined }[] = [];
  state.send = () => {
    sent.push({ cwd: process.cwd });
    return undefined;
  };
  const ports: Ports = {
    env: { HOME: join(dir, "home") },
    coordination: coordinationKit(state),
    dk: () => ({ status: 1, stdout: "", stderr: "unused" }),
    processes: () => (running ? [process] : []),
    panes: () => (running || pane.dead ? [pane] : []),
    tmux: (args) => {
      tmuxCalls.push(args);
      if (args[0] === "list-sessions") {
        return "";
      }
      if (args[0] === "new-session" || args[0] === "respawn-pane") {
        running = true;
        pane.dead = false;
        const launchedId = / (?:--resume|--session-id) (\S+)/.exec(args.at(-1)!)![1]!;
        process.conversation = launchedId;
        pane.conversation = launchedId;
        pane.frontends = [process];
        world.confirmed = false;
        world.submitted = 0;
        process.cwd = args[args.indexOf("-c") + 1]!;
        ask("trust", process.cwd);
        return "%1";
      }
      if (args[0] === "capture-pane") {
        // eslint-disable-next-line no-control-regex
        return args.includes("-e") ? shown() : shown().replaceAll(/\u001b\[\d+m/g, "");
      }
      if (args[0] === "send-keys") {
        world.confirmed = true;
      }
      if (args[0] === "display-message") {
        return `${world.copyMode ? "1" : "0"}\n${shown()}`;
      }
      if (args[0] === "if-shell") {
        const text = typedKeys(args);
        if (world.question) {
          answer(text);
        } else if (text === "Enter") {
          ask("move", world.prompt.replace("/cd ", ""));
          world.submitted = world.now;
          world.prompt = "";
        } else {
          world.prompt += text;
        }
        return "sent";
      }
      return "";
    },
    now: () => world.now,
    sleep: async (ms) => {
      world.now += ms;
      if (world.confirmed && world.exits) {
        exit();
      } else if (world.submitted && world.moves && !world.question) {
        process.cwd = cwd;
      }
    },
    ask: undefined,
  };
  const exit = () => {
    running = false;
    pane.dead = true;
    pane.frontends = [];
  };
  const ask = (name: "move" | "trust", directory: string) => {
    if (world.untrusted.includes(directory)) {
      world.question = { name, directory, yes: false };
    }
  };
  const answer = (key: string) => {
    const { directory, name, yes } = world.question!;
    if (key === world.lost[0]) {
      world.lost.shift();
      world.question!.yes = false;
      return;
    }
    if (key === "Down") {
      world.question!.yes = world.selects;
      return;
    }
    assert.equal(key, "Enter");
    assert.ok(yes, "Enter was sent while the declining option was highlighted");
    world.question = null;
    world.untrusted = world.untrusted.filter((path) => path !== directory);
    if (name === "move") {
      process.cwd = directory;
    }
  };
  const run = (command: typeof start, ...args: string[]) => command(ports, root, args);
  const launches = () =>
    tmuxCalls.filter(([name]) => name === "new-session" || name === "respawn-pane");
  /** The keys sent to the pane after the channel dialog. */
  const typed = () => tmuxCalls.filter(([name]) => name === "if-shell").map(typedKeys);
  return {
    configure,
    cwd,
    dir,
    exit,
    launches,
    ports,
    process,
    root,
    run,
    sent,
    state,
    typed,
    world,
  };
}

test("start launches in the root, and instructs the session only in its working directory", async (t) => {
  const { cwd, launches, root, run, sent, typed } = workspace(t, { moves: true });
  const { code, report } = await run(start, "project");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const [launch] = launches();
  assert.equal(launch![launch!.indexOf("-c") + 1], root);
  const settings = join(root, `.coordination-kit/launch/session-frontends/${id}.settings.json`);
  assert.ok(launch!.at(-1)!.includes(`claude --resume ${id} `));
  assert.ok(launch!.at(-1)!.includes(`--settings ${settings} --mcp-config`));
  assert.doesNotMatch(launch!.at(-1)!, /\/cd |'--'/);
  assert.deepEqual(typed(), [`/cd ${cwd}`, "Enter"]);
  assert.match(JSON.parse(readFileSync(settings, "utf8")).autoMemoryDirectory, /-project\/memory$/);
  assert.deepEqual(
    sent.map((message) => message.cwd),
    [cwd],
  );
  const [session] = report.sessions;
  assert.equal(session.state, "live");
  assert.equal(session.launchCwd, root);
  assert.equal(session.startupMessage.state, "sent");
  // The moved session is the role's live session, and a second start keeps it.
  const status = await run(readStatus, "--name", "project");
  assert.equal(status.report.sessions[0].state, "live");
  assert.ok(!status.report.problems.some((found: any) => found.subject === "project (claude)"));
  assert.equal((await run(start, "project")).report.sessions[0].action, "kept");
  assert.equal(launches().length, 1);
  assert.equal(sent.length, 1);
});

test("a session that stays in its launch directory is reported, preserved and not instructed", async (t) => {
  const { cwd, launches, process, root, run, sent, world } = workspace(t);
  const first = await run(start, "project");
  assert.equal(first.code, 1);
  assert.ok(world.now >= 60000 && world.now < 70000, `bounded wait, not ${world.now}`);
  const blocked = (report: any) => {
    const [found] = report.problems.filter((entry: any) => entry.subject === "project (claude)");
    assert.equal(found.code, "working-directory-not-reached");
    assert.equal(
      found.message.split(". ")[0],
      `The session runs in ${root}, not in its working directory ${cwd}`,
    );
    assert.match(found.message, /\. Run session start project --harness claude(?:\. |$)/);
    assert.equal(report.sessions[0].state, "blocked");
    assert.equal(Object.hasOwn(report.sessions[0], "problemCode"), false);
  };
  blocked(first.report);
  blocked((await run(readStatus, "--name", "project")).report);
  const again = await run(start, "project");
  assert.equal(again.code, 1);
  blocked(again.report);
  assert.equal(launches().length, 1, "a second start launches no duplicate");
  const unsent = await run(instruct, "--name", "project");
  assert.equal(unsent.code, 1);
  blocked({ ...unsent.report });
  assert.equal(unsent.report.sessions[0].startupMessage.state, "not-sent");
  assert.deepEqual(sent, []);
  // Only the launch directory has this code: any other directory is an unverified identity.
  process.cwd = "/elsewhere";
  const elsewhere = (await run(readStatus, "--name", "project")).report.problems;
  assert.ok(elsewhere.some((found: any) => found.code === "session-blocked"));
  assert.ok(!elsewhere.some((found: any) => found.code === "working-directory-not-reached"));
  // Once the user moves it, the existing command delivers the instructions.
  process.cwd = cwd;
  assert.equal((await run(instruct, "--name", "project")).code, 0);
  assert.equal(sent.length, 1);
});

test("a frontend that exits before it moves is blocked without waiting for the timeout", async (t) => {
  const { launches, run, sent, world } = workspace(t, { exits: true });
  const { code, report } = await run(start, "project");
  assert.equal(code, 1);
  assert.equal(report.problems[0].code, "working-directory-not-reached");
  assert.match(
    report.problems[0].message,
    /^The session ended before it reached its working directory\. Run session start project --harness claude$/,
  );
  assert.ok(world.now < 10000);
  assert.deepEqual(sent, []);
  // The exited pane is relaunched from the root.
  await run(start, "project");
  assert.equal(launches().at(-1)![0], "respawn-pane");
});

test("a live session without its instructions is a problem that does not block it", async (t) => {
  const { ports, run } = workspace(t, { moves: true });
  ports.coordination.sendMessage = async () => {
    throw new Error("store locked");
  };
  const { code, report } = await run(start, "project");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].state, "live");
  assert.deepEqual(
    report.problems.map((found: any) => found.code),
    ["instructions-not-sent"],
  );
});

test("a session that works in the root launches there without a move", async (t) => {
  const { launches, root, run, sent, state, typed } = workspace(t);
  state.roles[0]!.cwd = root;
  assert.equal((await run(start, "project")).code, 0);
  const [launch] = launches();
  assert.equal(launch![launch!.indexOf("-c") + 1], root);
  assert.doesNotMatch(launch!.at(-1)!, /\/cd |'--'/);
  assert.deepEqual(typed(), []);
  assert.equal(sent.length, 1);
});

test("an unusable working directory or settings file refuses the launch with its own code", async (t) => {
  const { cwd, dir, launches, run, state } = workspace(t);
  const refused = async (code: string) => {
    for (const { report } of [
      await run(start, "project"),
      await run(readStatus, "--name", "project"),
    ]) {
      assert.ok(
        report.problems.some(
          (found: any) => found.code === code && found.subject === "project (claude)",
        ),
      );
    }
    assert.equal((await run(check)).code, 1);
    assert.deepEqual(launches(), []);
  };
  writeFileSync(join(cwd, ".claude/settings.json"), "{");
  await refused("claude-settings-invalid");
  const unsupported = join(dir, "my project");
  state.roles[0]!.cwd = unsupported;
  mkdirSync(unsupported);
  await refused("working-directory-unsupported");
});

test("a rejected root origin is reported only with Remote Control", async (t) => {
  const { configure, root, run } = workspace(t);
  const codes = async () => {
    const status = await run(readStatus, "--name", "project");
    const checked = await run(check);
    return [status, checked].map(({ report }) =>
      report.problems
        .filter((found: any) => found.code === "remote-control-origin-rejected")
        .map((found: any) => found.message),
    );
  };
  execFileSync("git", ["init", "--quiet", root]);
  const origin = (...args: string[]) => execFileSync("git", ["-C", root, "remote", ...args]);
  origin("add", "origin", "https://user:SECRET@host/project/.git");
  assert.deepEqual(await codes(), [[], []], "Remote Control is off");
  configure(true);
  for (const messages of await codes()) {
    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0], /SECRET/);
  }
  origin("set-url", "origin", "git@host:owner/project.git");
  assert.deepEqual(await codes(), [[], []], "an accepted origin");
});

test("the move is typed at an empty prompt or over a suggestion, whatever draws the cursor", async (t) => {
  for (const prompt of [
    "",
    "\u001b[7m \u001b[0m",
    "\u001b[2mTry a task\u001b[0m",
    "\u001b[7mT\u001b[0;2mry a task\u001b[0m",
    "\u001b[0;38;2;9;9;9;2mTry\u001b[0m",
  ]) {
    const { ports, run, typed, world } = workspace(t, { moves: true });
    world.prompt = prompt;
    const { tmux } = ports;
    ports.tmux = (args) => {
      // Typing replaces a suggestion.
      if (args[0] === "if-shell" && typedKeys(args) !== "Enter") {
        world.prompt = "";
      }
      return tmux!(args);
    };
    // eslint-disable-next-line no-await-in-loop
    assert.equal((await run(start, "project")).code, 0, JSON.stringify(prompt));
    assert.equal(typed().length, 2);
  }
});

test("a pane that is not ready is never typed in, and the reason names only the obstacle", async (t) => {
  for (const [change, reason] of [
    [{ prompt: "SECRET draft" }, /holds a draft/],
    [{ prompt: "\u001b[38;2;1;2;3mSECRET" }, /holds a draft/],
    [{ prompt: "\n  SECRET second line" }, /holds a draft/],
    [{ copyMode: true }, /in copy mode/],
    [
      { dialog: "Do you trust the files in this folder?" },
      /Directory-trust prompt is waiting for the user\. Answer it in the pane, then run session start /,
    ],
    [{ dialog: "❯ 1. Yes\n  2. No" }, /unrecognized prompt/],
  ] as [Partial<ReturnType<typeof workspace>["world"]>, RegExp][]) {
    const { cwd, run, sent, typed, world } = workspace(t, { moves: true });
    Object.assign(world, change);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(start, "project");
    assert.equal(code, 1);
    assert.equal(report.problems[0].code, "working-directory-not-reached");
    assert.match(report.problems[0].message, reason);
    assert.ok(report.problems[0].message.includes(cwd));
    assert.doesNotMatch(JSON.stringify(report), /SECRET/);
    assert.deepEqual(typed(), []);
    assert.deepEqual(sent, []);
  }
});

test("a draft that the user finishes delays the move and does not prevent it", async (t) => {
  const { ports, run, typed, world } = workspace(t, { moves: true });
  world.prompt = "draft";
  const { sleep } = ports;
  ports.sleep = async (ms) => {
    await sleep!(ms);
    if (world.now >= 20000 && world.prompt === "draft") {
      world.prompt = "";
    }
  };
  assert.equal((await run(start, "project")).code, 0);
  assert.equal(typed().length, 2);
  assert.ok(world.submitted >= 20000);
});

test("Enter needs exactly the typed command, which is typed once", async (t) => {
  const { ports, run, typed, world } = workspace(t, { moves: true });
  const { tmux } = ports;
  ports.tmux = (args) => {
    const result = tmux!(args);
    if (args[0] === "if-shell") {
      world.prompt += " and more";
    }
    return result;
  };
  const { report } = await run(start, "project");
  assert.equal(typed().length, 1);
  assert.equal(report.problems[0].code, "working-directory-not-reached");
  assert.match(report.problems[0].message, /does not hold exactly/);
  assert.ok(world.now < 20000);
});

test("a command that wraps in a narrow pane is still recognised", async (t) => {
  const { ports, run, typed, world } = workspace(t, { moves: true });
  const { tmux } = ports;
  ports.tmux = (args) => {
    const result = tmux!(args);
    if (args[0] === "if-shell" && world.prompt) {
      world.prompt = `${world.prompt.slice(0, 20)}\n  ${world.prompt.slice(20)}`;
    }
    return result;
  };
  assert.equal((await run(start, "project")).code, 0);
  assert.equal(typed().length, 2);
});

test("keys that the guard refuses are not counted as typed", async (t) => {
  const { ports, run, typed, world } = workspace(t, { moves: true });
  const { tmux } = ports;
  ports.tmux = (args) => (args[0] === "if-shell" && world.now < 10000 ? "" : tmux!(args));
  assert.equal((await run(start, "project")).code, 0);
  assert.equal(typed().length, 2);
  assert.ok(world.submitted >= 10000);
});

test("a start interrupted before the move leaves a session that every command reports", async (t) => {
  const { launches, ports, run, sent, typed, world } = workspace(t, { moves: true });
  const { sleep } = ports;
  world.prompt = "draft";
  ports.sleep = async (ms) => {
    await sleep!(ms);
    if (world.now > 5000) {
      // The process is gone: nothing later in start runs.
      throw new Error("interrupted");
    }
  };
  await run(start, "project");
  ports.sleep = sleep!;
  for (const [command, ...args] of [
    [readStatus, "--name", "project"],
    [instruct, "--name", "project"],
    [start, "project"],
  ] as [typeof start, ...string[]][]) {
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(command, ...args);
    assert.ok(report.problems.some((found: any) => found.code === "working-directory-not-reached"));
  }
  assert.equal(launches().length, 1);
  assert.deepEqual(typed(), []);
  assert.deepEqual(sent, []);
});

test("the user's yes on the command line answers both trust dialogs, and nothing less does", async (t) => {
  const { cwd, launches, root, run, sent, typed, world } = workspace(t, { moves: true });
  world.untrusted = [root, cwd];
  const command =
    `run node ${root}/node_modules/@andornaut/coordination-kit/dist/cli.js --workspace ${root} ` +
    `session start project --harness claude --trust ${root} --trust ${cwd}`;
  const refused = ({ report }: { report: any }, directory: string) => {
    const [found] = report.problems;
    assert.equal(found.code, "directory-not-trusted");
    assert.ok(found.message.startsWith(`claude does not trust ${directory}. Ask the user`));
    assert.ok(found.message.endsWith(command), found.message);
  };
  refused(await run(start, "project"), root);
  // Agreement to another directory is none to this one.
  refused(await run(start, "project", "--trust", cwd), root);
  assert.deepEqual(typed(), []);
  await assert.rejects(run(start, "project", "--trust", "/elsewhere"), /no selected session uses/);
  // Each start goes on from the dialog that the one before it left.
  refused(await run(start, "project", "--trust", root), cwd);
  assert.deepEqual(typed(), ["Down", "Enter", `/cd ${cwd}`, "Enter"]);
  assert.deepEqual(sent, []);
  const { code, report } = await run(start, "project", "--trust", root, "--trust", cwd);
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(typed().slice(4), ["Down", "Enter"]);
  assert.equal(report.sessions[0].action, "continued");
  assert.equal(launches().length, 1);
  assert.equal(sent.length, 1);
});

test("a trusted parent answers both trust dialogs like --trust, also those that a start left", async (t) => {
  const { cwd, launches, root, run, sent, typed, world } = workspace(t, { moves: true });
  world.untrusted = [root, cwd];
  assert.equal((await run(start, "project")).report.problems[0].code, "directory-not-trusted");
  // A parent does not cover itself.
  writeUserConfig({ trustedParents: [root] });
  assert.equal((await run(start, "project")).code, 1);
  assert.deepEqual(typed(), []);
  writeUserConfig({ trustedParents: [join(root, "..")] });
  const { code, report } = await run(start, "project");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(typed(), ["Down", "Enter", `/cd ${cwd}`, "Enter", "Down", "Enter"]);
  assert.deepEqual([launches().length, sent.length], [1, 1]);
});

test("Claude's dialog that lists what the settings run stays for the user below a trusted parent", async (t) => {
  const { root, run, typed, world } = workspace(t);
  writeUserConfig({ trustedParents: [join(root, "..")] });
  world.untrusted = [root];
  world.listsSettings = true;
  const { code, report } = await run(start, "project");
  assert.equal(code, 1);
  assert.match(report.problems[0].message, /Directory-trust prompt is waiting for the user/);
  assert.deepEqual(typed(), []);
});

test("a terminal asks one question for every directory, and only a yes answers the dialogs", async (t) => {
  for (const [reply, agrees] of [
    ["y", true],
    [" Yes ", true],
    ["", false],
    ["n", false],
    ["yep", false],
  ] as const) {
    const { cwd, ports, root, run, sent, typed, world } = workspace(t, { moves: true });
    world.untrusted = [root, cwd];
    const questions: string[] = [];
    ports.ask = async (question) => {
      questions.push(question);
      world.now += 600000;
      return reply;
    };
    // eslint-disable-next-line no-await-in-loop
    const { code } = await run(start, "project");
    assert.deepEqual(questions, [
      `Trust ${root}, ${cwd}, with any skills and plugins in there, for claude? [y/N] `,
    ]);
    assert.equal(code, agrees ? 0 : 1, reply);
    assert.equal(typed().length, agrees ? 6 : 0);
    assert.equal(sent.length, agrees ? 1 : 0);
  }
});

test("a trust dialog that loses a key gets it again", async (t) => {
  for (const untrusted of ["root", "cwd"] as const) {
    const world = workspace(t, { moves: true });
    const { cwd, root, run, typed } = world;
    world.world.untrusted = [{ cwd, root }[untrusted]];
    world.world.lost = ["Down", "Enter"];
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(start, "project", "--trust", root, "--trust", cwd);
    assert.equal(code, 0, JSON.stringify(report.problems));
    const first = typed().indexOf("Down");
    const keys = typed().slice(first, first + 5);
    assert.deepEqual(keys, ["Down", "Down", "Enter", "Down", "Enter"]);
  }
});

test("no Enter goes to a trust dialog for another directory, or with the other option highlighted", async (t) => {
  const { cwd, root, run, typed, world } = workspace(t, { moves: true });
  const agreed = ["project", "--trust", root, "--trust", cwd];
  world.untrusted = [root];
  world.selects = false;
  const stuck = await run(start, ...agreed);
  assert.match(stuck.report.problems[0].message, /directory-trust prompt was not answered$/);
  const keys = typed();
  assert.deepEqual([...new Set(keys)], ["Down"]);
  world.question!.directory = `${root}/other`;
  const other = await run(start, ...agreed);
  assert.match(
    other.report.problems[0].message,
    /Directory-trust prompt is waiting for the user\. Answer it in the pane, then run session start /,
  );
  assert.deepEqual(typed(), keys);
});

test("only start answers a trust dialog, and the others name it", async (t) => {
  const { cwd, root, run, typed, world } = workspace(t, { moves: true });
  world.untrusted = [cwd];
  await run(start, "project");
  const before = typed().length;
  for (const [command, ...args] of [
    [regroup, "--name", "project"],
    [readStatus, "--name", "project"],
    [instruct, "--name", "project"],
  ] as [typeof start, ...string[]][]) {
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(command, ...args);
    assert.match(JSON.stringify(report.problems), /Directory-trust prompt is waiting/);
  }
  assert.equal(typed().length, before);
  assert.equal((await run(start, "project", "--trust", root, "--trust", cwd)).code, 0);
});

test("start continues a session at the channels dialog or in its launch directory", async (t) => {
  const { cwd, launches, ports, run, sent, typed, world } = workspace(t, { moves: true });
  const { sleep } = ports;
  const interrupted = async () => {
    ports.sleep = async () => {
      throw new Error("interrupted");
    };
    await run(start, "project").catch(() => {});
    ports.sleep = sleep!;
  };
  await interrupted();
  world.confirmed = false;
  await interrupted();
  assert.deepEqual([typed(), sent, world.confirmed], [[], [], true]);
  world.confirmed = false;
  assert.equal((await run(start, "project")).code, 0);
  assert.deepEqual(typed(), [`/cd ${cwd}`, "Enter"]);
  assert.equal(sent.length, 1);
  assert.equal(launches().length, 1);
});

test("start submits the move that an interrupted one typed, and no other text", async (t) => {
  const { cwd, run, typed, world } = workspace(t, { moves: true });
  world.prompt = "a question";
  assert.equal((await run(start, "project")).code, 1);
  world.prompt = `/cd ${cwd}x`;
  assert.equal((await run(start, "project")).code, 1);
  assert.deepEqual(typed(), []);
  world.prompt = `/cd ${cwd}`;
  const { code, report } = await run(start, "project");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.deepEqual(typed(), ["Enter"]);
});

test("a stranded session that is busy is not typed in", async (t) => {
  const { run, sent, typed, world } = workspace(t);
  await run(start, "project");
  const before = typed().length;
  world.moves = true;
  world.submitted = 0;
  world.screen = "✻ Working… (3s · thinking)";
  const busy = await run(start, "project");
  assert.match(
    busy.report.problems[0].message,
    /The session is busy\. Run session start project --harness claude$/,
  );
  assert.equal(typed().length, before);
  world.screen = "Welcome back";
  assert.equal((await run(start, "project")).code, 0);
  assert.equal(sent.length, 1);
});

test("a live session whose conversation quotes a trust dialog is kept", async (t) => {
  const { cwd, root, run, typed, world } = workspace(t, { moves: true });
  await run(start, "project");
  const before = typed().length;
  world.screen = trustDialog("trust", root);
  const { code, report } = await run(start, "project", "--trust", root, "--trust", cwd);
  assert.equal(code, 0);
  assert.equal(report.sessions[0].action, "kept");
  assert.equal(typed().length, before);
});

/** What Claude 2.1.358 shows for LONG in a pane that is too narrow or too low for it. */
const LONG =
  "/home/sampleusr/src/github.com/sampleusr/ck-live-trust-dialog-with-a-long-folder-name" +
  "/project-with-a-long-name-0123456789";
const LONG_PATHS = {
  "trust, 80 columns": `
 │ /home/sampleusr/src/github.com/sampleusr/ck-live-trust-dialog-with-a-long-fo
 │ lder-name/project-with-a-long-name-0123456789`,
  "trust, 40 columns": `
 │ /home/sampleusr/src/github.com/sampl
 │ eusr/ck-live-trust-dialog-with-a-lon
 │ g-folder-name/project-with-a-long-na
 │ me-0123456789`,
  "trust, 80 columns and 13 rows": `
 /home/sampleusr/src/github.co… [+63 chars] …t-with-a-long-name-0123456789`,
  "move, 80 columns": `
   /home/sampleusr/src/github.com/sampleusr/ck-live-trust-dialog-with-a-long-
   folder-name/project-with-a-long-name-0123456789`,
  "move, 50 columns": `
   /home/sampleusr/src/github.com/sampleusr/ck-
   live-trust-dialog-with-a-long-folder-name/pr
   oject-with-a-long-name-0123456789`,
};

test.each(Object.entries(LONG_PATHS))(
  "a trust dialog is answered for the whole path that it shows: %s",
  (name, shown) => {
    const dialog = trustDialog(name.startsWith("move") ? "move" : "trust", "PATH");
    const text = dialog.replace(/\n *PATH/, () => shown);
    assert.notEqual(text, dialog);
    assert.equal(trustSelection(text, LONG), "no");
    for (const other of [
      LONG.replace("/home/s", "/home/t"),
      LONG.replace("0123456789", "0123456780"),
      LONG.replace("-folder", "-older"),
      `${LONG}/sub`,
      LONG.slice(0, -1),
      LONG.slice(1),
    ]) {
      assert.equal(trustSelection(text, other), null, other);
    }
  },
);

test("a wrapped path can lose a space, and a cut one that shows little is not answered", () => {
  const shows = (path: string, directory: string) =>
    trustSelection(trustDialog("trust", "PATH").replace("PATH", path), directory);
  assert.equal(shows("│ /srv/my\n │ project", "/srv/my project"), "no");
  assert.equal(shows("│ /srv/my\n │ project", "/srv/myproject"), "no");
  assert.equal(shows("│ /srv/my project", "/srv/myproject"), null);
  assert.equal(shows("/srv/my\n project", "/srv/my project"), null);
  assert.equal(
    shows("/srv/ada-abc… [+4 chars] …-0123456789a", "/srv/ada-abcWXYZ-0123456789a"),
    "no",
  );
  assert.equal(
    shows("/srv/ada-ab… [+5 chars] …-0123456789a", "/srv/ada-abcWXYZ-0123456789a"),
    null,
  );
  assert.equal(
    shows("/srv/ada-abc… [+5 chars] …0123456789a", "/srv/ada-abcWXYZ-0123456789a"),
    null,
  );
});

test("only the captured dialogs for exactly one directory can be answered", () => {
  for (const name of ["trust", "move"] as const) {
    const text = trustDialog(name, "/w/ada");
    assert.equal(trustSelection(`before\n${text}\n\n`, "/w/ada"), "no");
    assert.equal(trustSelection(trustDialog(name, "/w/ada", true), "/w/ada"), "yes");
    for (const changed of [
      trustDialog(name, "/w/ada-2"),
      trustDialog(name, "/w\n /adb"),
      text.replace("Learn more", "Learn more\n This folder configures hooks that run commands"),
      text.replace("  Yes", "❯ Yes"),
      text.replace("❯ No", "  No"),
      text.replace(/Yes, .*/, "Yes, and its repository"),
      `${text}\n❯\u00a0`,
    ]) {
      assert.equal(trustSelection(changed, "/w/ada"), null, changed);
    }
  }
  // The agreement covers skills and plugins, but nothing else that the dialog lists.
  const plain = trustDialog("move", "/w/ada");
  const skills = plain.replace("   Files", "   ⚠ This directory adds skills or plugins\n   Files");
  assert.notEqual(skills, plain);
  assert.equal(trustSelection(skills, "/w/ada"), "no");
  assert.equal(trustSelection(skills.replace("or plugins", "or hooks"), "/w/ada"), null);
});
