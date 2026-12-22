// A Claude session that launches in the workspace root and moves to its checkout, through the real
// start, status, instructions and stop commands with a simulated tmux and process table.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { test, type TestContext } from "vitest";

import { main as check } from "./check.ts";
import { normaliseRoleList } from "./coordination-cli.ts";
import { main as sessions } from "./sessions.ts";
import { main as start, reachCheckouts } from "./start.ts";
import { main as stop } from "./stop.ts";
import { virtualClock } from "./testing/clock.ts";
import { coordinationKit, roleEntry, sendingKit } from "./testing/coordination-kit.ts";
import type { Pane, Ports, ProcessInfo } from "./types.ts";

/** The literal text that a guarded send types, or the name of its key. */
const typedKeys = (args: string[]): string => {
  const command = args.at(-1)!;
  return / -l "(.*)" ;/.exec(command)?.[1] ?? / (\w+) ;/.exec(command)![1]!;
};

const id = "12345678-1234-1234-1234-123456789abc";
const fresh = "abcdefab-1234-4234-8234-123456789abc";
const dialog = [
  "WARNING: Loading development channels",
  "Channels: server:coordination-kit",
  "❯ 1. I am using this for local development",
  "  2. Exit",
].join("\n");

/** Claude's prompt as `capture-pane -e -p` prints it, holding TEXT, between its rules. */
const promptOf = (text = "") => `────\n\u001b[39m❯\u00a0${text}\n────\n  ? for shortcuts`;
const ACTIVE = "  /remote-control is active · Continue here, on your phone, or at https://example";

/**
 * `moves` is whether a submitted `/cd` works, and `exits` whether the frontend exits once the channel
 * dialog is confirmed. world.registersAt is when Remote Control registers.
 */
function workspace(t: TestContext, { exits = false, moves = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "checkout-move-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const root = join(dir, "workspace");
  const cwd = join(dir, "app");
  mkdirSync(root);
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(root, "node_modules"),
  );
  const configure = (remoteControl: boolean) =>
    writeFileSync(
      join(root, "workspace-kit.json"),
      JSON.stringify({
        schema: 6,
        tmuxSessionSuffix: "fixture",
        harnesses: { claude: { remoteControl } },
      }),
    );
  configure(false);
  const state = {
    revision: 1,
    handoffs: {},
    roles: [
      roleEntry("app", {
        harness: "claude",
        conversations: { claude: id },
        cwd,
        claudeLaunchCwd: root,
      }),
    ],
  };
  const world = {
    moves,
    exits,
    confirmed: false,
    now: 0,
    screen: "Welcome back",
    registersAt: Infinity,
    /** What the prompt holds, in capture-pane form. */
    prompt: "",
    copyMode: false,
    /** When `/cd` was submitted. */
    submitted: 0,
  };
  const screen = () =>
    [world.screen, world.now >= world.registersAt ? ACTIVE : "", promptOf(world.prompt)].join("\n");
  const process: ProcessInfo = { pid: 42, harness: "claude", id, mode: "auto", cwd: root };
  const pane: Pane = {
    pane: "%1",
    session: "claude-fixture",
    name: "app",
    role: "app",
    harness: "claude",
    id,
    frontends: [process],
  };
  let running = false;
  const tmuxCalls: string[][] = [];
  const sent: { args: string[]; cwd: string | undefined }[] = [];
  let report: any;
  const ports: Ports = {
    env: { HOME: join(dir, "home") },
    ck: sendingKit(coordinationKit(state), (args) => {
      sent.push({ args, cwd: process.cwd });
      return { message: { id: "m", state: "sent" }, wake: { status: "accepted" } };
    }),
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
        const launchedId = /'(?:--resume|--session-id)' '([^']+)'/.exec(args.at(-1)!)![1]!;
        process.id = launchedId;
        pane.id = launchedId;
        pane.frontends = [process];
        world.confirmed = false;
        world.submitted = 0;
        process.cwd = args[args.indexOf("-c") + 1]!;
        return "%1";
      }
      if (args[0] === "capture-pane") {
        return world.confirmed ? screen() : dialog;
      }
      if (args[0] === "send-keys") {
        world.confirmed = true;
      }
      if (args[0] === "display-message") {
        return world.copyMode ? "1" : "0";
      }
      if (args[0] === "if-shell") {
        const text = typedKeys(args);
        if (text === "Enter") {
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
      } else if (world.submitted && world.moves) {
        process.cwd = cwd;
      }
    },
    startupWait: async () => {},
    pendingRoles: () => new Set(),
    setWakePaused: () => {},
    output: (text) => (report = JSON.parse(text)),
  };
  const exit = () => {
    running = false;
    pane.dead = true;
    pane.frontends = [];
  };
  const run = async (
    command: (ports: Ports, argv: string[]) => number | Promise<number>,
    ...args: string[]
  ) => ({ code: await command(ports, [...args, "--root", root]), report });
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
    tmuxCalls,
    typed,
    world,
  };
}

test("start launches in the root, and instructs the session only in its checkout", async (t) => {
  const { cwd, launches, root, run, sent, typed } = workspace(t, { moves: true });
  const { code, report } = await run(start, "app");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const [launch] = launches();
  assert.equal(launch![launch!.indexOf("-c") + 1], root);
  const settings = join(root, `.workspace-kit/session-frontends/${id}.settings.json`);
  assert.ok(launch!.at(-1)!.includes(`'claude' '--resume' '${id}'`));
  assert.ok(launch!.at(-1)!.includes(`'--settings' '${settings}' '--mcp-config'`));
  assert.doesNotMatch(launch!.at(-1)!, /\/cd |'--'/);
  assert.deepEqual(typed(), [`/cd ${cwd}`, "Enter"]);
  assert.match(JSON.parse(readFileSync(settings, "utf8")).autoMemoryDirectory, /-app\/memory$/);
  assert.deepEqual(
    sent.map((message) => message.cwd),
    [cwd],
  );
  const [session] = report.sessions;
  assert.equal(session.state, "live");
  assert.equal(session.launchCwd, root);
  assert.equal(session.orientation.state, "sent");
  // The moved session is the role's live session, and a second start keeps it.
  const status = await run(sessions, "status", "app");
  assert.equal(status.report.sessions[0].state, "live");
  assert.ok(!status.report.problems.some((found: any) => found.subject === "app"));
  assert.equal((await run(start, "app")).report.sessions[0].action, "preserved");
  assert.equal(launches().length, 1);
  assert.equal(sent.length, 1);
});

test("a session that stays in its launch directory is reported, preserved and not instructed", async (t) => {
  const { cwd, launches, process, root, run, sent, tmuxCalls, world } = workspace(t);
  const first = await run(start, "app");
  assert.equal(first.code, 1);
  assert.ok(world.now >= 60000 && world.now < 70000, `bounded wait, not ${world.now}`);
  const blocked = (report: any) => {
    const [found] = report.problems.filter((entry: any) => entry.subject === "app");
    assert.equal(found.code, "checkout-not-reached");
    assert.ok(found.message.includes(`launch directory ${root}, not its checkout ${cwd}`));
    assert.equal(report.sessions[0].state, "blocked");
    assert.equal(Object.hasOwn(report.sessions[0], "problemCode"), false);
  };
  blocked(first.report);
  blocked((await run(sessions, "status", "app")).report);
  const again = await run(start, "app");
  assert.equal(again.code, 1);
  blocked(again.report);
  assert.equal(launches().length, 1, "a second start launches no duplicate");
  tmuxCalls.length = 0;
  const stopped = await run(stop, "app");
  assert.equal(stopped.code, 1);
  blocked(stopped.report);
  assert.deepEqual(tmuxCalls, [], "stop sends no key to it");
  const unsent = await run(sessions, "instructions", "--send", "app");
  assert.equal(unsent.code, 1);
  blocked({ ...unsent.report });
  assert.equal(unsent.report.sessions[0].orientation.state, "not-sent");
  assert.deepEqual(sent, []);
  // Only the launch directory has this code: any other directory is an unverified identity.
  process.cwd = "/elsewhere";
  const elsewhere = (await run(sessions, "status", "app")).report.problems;
  assert.ok(elsewhere.some((found: any) => found.code === "session-blocked"));
  assert.ok(!elsewhere.some((found: any) => found.code === "checkout-not-reached"));
  // Once the user moves it, the existing command delivers the instructions.
  process.cwd = cwd;
  assert.equal((await run(sessions, "instructions", "--send", "app")).code, 0);
  assert.equal(sent.length, 1);
});

test("a prompt that keeps a session in its launch directory is part of the reason", async (t) => {
  const { run, world } = workspace(t);
  world.screen = "Do you trust the files in this folder?";
  const { report } = await run(start, "app");
  assert.equal(report.problems[0].code, "checkout-not-reached");
  assert.match(report.problems[0].message, /Directory-trust prompt is waiting for the user$/);
});

test("a frontend that exits before it moves is blocked without waiting for the timeout", async (t) => {
  const { launches, run, sent, world } = workspace(t, { exits: true });
  const { code, report } = await run(start, "app");
  assert.equal(code, 1);
  assert.equal(report.problems[0].code, "checkout-not-reached");
  assert.match(report.problems[0].message, /exited before it reached its checkout/);
  assert.ok(world.now < 10000);
  assert.deepEqual(sent, []);
  // The exited pane is relaunched from the root.
  await run(start, "app");
  assert.equal(launches().at(-1)![0], "respawn-pane");
});

test("a live session without its instructions is a problem that does not block it", async (t) => {
  const { ports, run } = workspace(t, { moves: true });
  const { ck } = ports;
  ports.ck = (root, args, env) =>
    args[0] === "msg" ? { status: 1, stderr: "store locked" } : ck!(root, args, env);
  const { code, report } = await run(start, "app");
  assert.equal(code, 1);
  assert.equal(report.sessions[0].state, "live");
  assert.deepEqual(
    report.problems.map((found: any) => found.code),
    ["instructions-not-sent"],
  );
});

test("a role whose launch directory is its checkout launches there without a move", async (t) => {
  const { cwd, launches, run, sent, state } = workspace(t);
  state.roles[0]!.claudeLaunchCwd = cwd;
  assert.equal((await run(start, "app")).code, 0);
  const [launch] = launches();
  assert.equal(launch![launch!.indexOf("-c") + 1], cwd);
  assert.doesNotMatch(launch!.at(-1)!, /\/cd |--settings|'--'/);
  assert.equal(sent.length, 1);
});

/** Hand the role from Codex to Claude; TARGET is its registered Claude conversation. */
function handoff({ state }: ReturnType<typeof workspace>, target: string | null) {
  state.roles[0]!.harness = "codex";
  state.roles[0]!.conversations = { claude: target, codex: fresh, mistral: null };
  state.handoffs = { "ho-1": { state: "preparing", to: "claude", roles: ["app"] } };
}

test("a held handoff target launches in the root and gets its prompt from its launch settings", async (t) => {
  const fixture = workspace(t, { moves: true });
  const { cwd, launches, root, run, sent, state, typed } = fixture;
  handoff(fixture, id);
  const { code, report } = await run(start, "--handoff", "ho-1");
  assert.equal(code, 0, JSON.stringify(report.problems));
  const [session] = report.sessions;
  assert.equal(session.state, "live");
  assert.equal(session.launchCwd, root);
  assert.equal(session.initialPrompt, "requested");
  assert.equal(session.orientation, undefined);
  assert.deepEqual(sent, []);
  const [launch] = launches();
  assert.equal(launch![launch!.indexOf("-c") + 1], root);
  assert.deepEqual(typed(), [`/cd ${cwd}`, "Enter"]);
  assert.doesNotMatch(launch!.at(-1)!, /\/cd |'--'|Prepare handoff/);
  const files = join(root, ".workspace-kit/session-frontends");
  const settings = () => readFileSync(join(files, `${id}.settings.json`), "utf8");
  assert.match(readFileSync(join(files, `${id}.prompt.txt`), "utf8"), /^Prepare handoff ho-1 /);
  assert.match(settings(), /asyncRewake/);
  // After completion the same conversation starts as an ordinary role session.
  state.handoffs = {};
  state.roles[0]!.harness = "claude";
  fixture.exit();
  assert.equal((await run(start, "app")).code, 0);
  assert.equal(launches().length, 2);
  assert.doesNotMatch(settings(), /asyncRewake/);
  assert.equal(existsSync(join(files, `${id}.prompt.txt`)), false);
  assert.equal(sent.length, 1);
});

test("a fresh held target is verified by its new conversation, and reported when it does not move", async (t) => {
  for (const moves of [true, false]) {
    const fixture = workspace(t, { moves });
    handoff(fixture, null);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await fixture.run(start, "--handoff", "ho-1", "--new");
    const [session] = report.sessions;
    assert.equal(session.registered, false);
    assert.equal(session.initialPrompt, "requested");
    assert.equal(session.state, moves ? "live" : "blocked");
    assert.equal(code, moves ? 0 : 1);
    assert.deepEqual(
      report.problems.map((found: any) => found.code),
      moves ? [] : ["checkout-not-reached"],
    );
    assert.deepEqual(fixture.sent, []);
  }
});

test("a held target launches in its checkout when settings disable hooks", async (t) => {
  const fixture = workspace(t);
  const { cwd, launches, root, run, sent } = fixture;
  handoff(fixture, id);
  mkdirSync(join(root, ".claude"));
  writeFileSync(join(root, ".claude/settings.json"), "{");
  const refused = await run(start, "--handoff", "ho-1");
  assert.equal(refused.report.problems[0].code, "checkout-settings-invalid");
  assert.deepEqual(launches(), []);
  writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ disableAllHooks: true }));
  const { code, report } = await run(start, "--handoff", "ho-1");
  assert.equal(code, 0);
  assert.match(report.sessions[0].launchReason, /settings disable the hooks/);
  assert.equal(report.sessions[0].launchCwd, undefined);
  const [launch] = launches();
  assert.equal(launch![launch!.indexOf("-c") + 1], cwd);
  assert.match(launch!.at(-1)!, /'--' 'Prepare handoff ho-1 /);
  assert.doesNotMatch(launch!.at(-1)!, /\/cd |--settings/);
  assert.deepEqual(sent, []);
});

test("an unusable checkout path or settings file refuses the launch with its own code", async (t) => {
  const { cwd, dir, launches, ports, root, run, state } = workspace(t);
  const refused = async (code: string) => {
    for (const { report } of [await run(start, "app"), await run(sessions, "status", "app")]) {
      assert.ok(
        report.problems.some((found: any) => found.code === code && found.subject === "app"),
      );
    }
    assert.equal(await check(ports, ["app", "--root", root]), 1);
    assert.deepEqual(launches(), []);
  };
  writeFileSync(join(cwd, ".claude/settings.json"), "{");
  await refused("checkout-settings-invalid");
  state.roles[0]!.cwd = join(dir, "my app");
  mkdirSync(join(dir, "my app"));
  await refused("checkout-path-unsupported");
});

test("a rejected root origin is reported only for Remote Control launches from the root", async (t) => {
  const { configure, cwd, root, run, state } = workspace(t);
  const codes = async () => {
    const status = await run(sessions, "status", "app");
    const checked = await run((ports, args) => check(ports, args), "app");
    return [status, checked].map(({ report }) =>
      report.problems
        .filter((found: any) => found.code === "remote-control-origin-rejected")
        .map((found: any) => found.message),
    );
  };
  execFileSync("git", ["init", "--quiet", root]);
  const origin = (...args: string[]) => execFileSync("git", ["-C", root, "remote", ...args]);
  origin("add", "origin", "https://user:SECRET@host/app/.git");
  assert.deepEqual(await codes(), [[], []], "Remote Control is off");
  configure(true);
  for (const messages of await codes()) {
    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0], /SECRET/);
  }
  state.roles[0]!.claudeLaunchCwd = cwd;
  assert.deepEqual(await codes(), [[], []], "no role launches from the root");
  state.roles[0]!.claudeLaunchCwd = root;
  origin("set-url", "origin", "git@host:owner/app.git");
  assert.deepEqual(await codes(), [[], []], "an accepted origin");
});

test("the move waits for Remote Control to register", async (t) => {
  const { configure, ports, process, run, typed, world } = workspace(t, { moves: true });
  configure(true);
  process.remoteRequested = true;
  world.registersAt = 12000;
  const { tmux } = ports;
  ports.tmux = (args) => {
    assert.ok(args[0] !== "if-shell" || world.now >= 12000, "typed before the registration");
    return tmux!(args);
  };
  const { code, report } = await run(start, "app");
  assert.equal(code, 0, JSON.stringify(report.problems));
  assert.equal(typed().length, 2);
});

test("a quoted registration message does not count, and the session still moves", async (t) => {
  const { configure, process, run, world } = workspace(t, { moves: true });
  configure(true);
  process.remoteRequested = true;
  world.screen = 'the pane shows /remote-control is active\n"/remote-control is active"';
  const { code, report } = await run(start, "app");
  assert.equal(code, 1);
  assert.ok(world.submitted >= 30000 && world.submitted < 33000, String(world.submitted));
  assert.equal(report.sessions[0].state, "live");
  assert.equal(Object.hasOwn(report.sessions[0], "unregistered"), false);
  assert.deepEqual(
    report.problems.map((found: any) => found.code),
    ["remote-control-not-registered"],
  );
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
    assert.equal((await run(start, "app")).code, 0, JSON.stringify(prompt));
    assert.equal(typed().length, 2);
  }
});

test("a pane that is not ready is never typed in, and the reason names only the obstacle", async (t) => {
  for (const [change, reason] of [
    [{ prompt: "SECRET draft" }, /holds a draft/],
    [{ prompt: "\u001b[38;2;1;2;3mSECRET" }, /holds a draft/],
    [{ prompt: "\n  SECRET second line" }, /holds a draft/],
    [{ copyMode: true }, /in copy mode/],
    [{ screen: "Do you trust the files in this folder?" }, /Directory-trust prompt/],
    [{ screen: "❯ 1. Yes\n  2. No" }, /unrecognized prompt/],
  ] as [Partial<ReturnType<typeof workspace>["world"]>, RegExp][]) {
    const { cwd, run, sent, typed, world } = workspace(t, { moves: true });
    Object.assign(world, change);
    // eslint-disable-next-line no-await-in-loop
    const { code, report } = await run(start, "app");
    assert.equal(code, 1);
    assert.equal(report.problems[0].code, "checkout-not-reached");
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
  assert.equal((await run(start, "app")).code, 0);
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
  const { report } = await run(start, "app");
  assert.equal(typed().length, 1);
  assert.equal(report.problems[0].code, "checkout-not-reached");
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
  assert.equal((await run(start, "app")).code, 0);
  assert.equal(typed().length, 2);
});

test("keys that the guard refuses are not counted as typed", async (t) => {
  const { ports, run, typed, world } = workspace(t, { moves: true });
  const { tmux } = ports;
  ports.tmux = (args) => (args[0] === "if-shell" && world.now < 10000 ? "" : tmux!(args));
  assert.equal((await run(start, "app")).code, 0);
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
  await run(start, "app");
  ports.sleep = sleep!;
  for (const [command, ...args] of [
    [sessions, "status", "app"],
    [sessions, "instructions", "--send", "app"],
    [stop, "app"],
    [start, "app"],
  ] as [typeof start, ...string[]][]) {
    // eslint-disable-next-line no-await-in-loop
    const { report } = await run(command, ...args);
    assert.ok(report.problems.some((found: any) => found.code === "checkout-not-reached"));
  }
  assert.equal(launches().length, 1);
  assert.deepEqual(typed(), []);
  assert.deepEqual(sent, []);
});

test("a slow session does not delay another", async () => {
  const root = "/workspace";
  const names = ["fast", "slow"];
  const ids: Record<string, string> = { fast: id, slow: fresh };
  const processes = names.map((_, index): ProcessInfo => {
    return { pid: index + 1, harness: "claude", id: ids[names[index]!]!, mode: "auto", cwd: root };
  });
  const clock = virtualClock();
  const prompts = ["", ""];
  const movedAt: number[] = [];
  const roleList = normaliseRoleList({
    schema: 1,
    revision: 1,
    root,
    stateDir: `${root}/.coordination-kit`,
    codexControlSocket: null,
    apps: names.map((app) => ({ app, short: app, instructions: null })),
    roles: names.map((name) =>
      roleEntry(name, {
        harness: "claude",
        conversations: { claude: ids[name]! },
        cwd: `/${name}`,
        claudeLaunchCwd: root,
      }),
    ),
  });
  const panes = names.map((name, index): Pane => {
    return {
      pane: `%${index}`,
      session: "claude-fixture",
      name,
      role: name,
      harness: "claude",
      id: ids[name]!,
      frontends: [processes[index]!],
    };
  });
  const results = await reachCheckouts(
    {
      ...clock,
      processes: () => processes,
      panes: () => panes,
      tmux: (args) => {
        const index = Number(args[args.indexOf("-t") + 1]!.slice(1));
        if (args[0] === "display-message") {
          return "0";
        }
        if (args[0] === "capture-pane") {
          const active = index === 0 || clock.now() >= 20000;
          return `${active ? ACTIVE : ""}\n${promptOf(prompts[index])}`;
        }
        if (typedKeys(args) === "Enter") {
          processes[index]!.cwd = `/${names[index]}`;
          movedAt[index] = clock.now();
        } else {
          prompts[index] = typedKeys(args);
        }
        return "sent";
      },
    },
    roleList,
    {
      tmuxSessionSuffix: "fixture",
      claude: { mode: "auto", remoteControl: true },
      codex: { mode: "auto" },
      mistral: { mode: "auto" },
      deliveryManaged: false,
      deliveryNotify: [],
    },
    names.map((role, index) => ({
      role,
      harness: "claude",
      state: "blocked",
      pane: `%${index}`,
    })),
    { id: "ho-1", state: "preparing", to: "claude", roles: names },
  );
  assert.deepEqual(
    results.map(({ role, state, unregistered }) => [role, state, unregistered]),
    [
      ["fast", "live", undefined],
      ["slow", "live", undefined],
    ],
  );
  assert.ok(movedAt[0]! < 2000);
  assert.ok(movedAt[1]! >= 20000 && movedAt[1]! < 23000);
});
