// One-off tasks from the command line to the store, with tmux and the harnesses simulated.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { OPERATOR } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { fakePiRoam } from "../../launch/testing/piRoam.ts";
import { readRegistry } from "../../registry/store.ts";
import { ART, GAME, storeFixture, TECH, withStore } from "../../store/testStore.ts";
import { cliAt, textAt } from "../../testCli.ts";
import { closeCommand } from "../store/messages.ts";
import { USE_INSTRUCTIONS } from "../useInstructions.ts";
import { coordinationOf } from "./coordination.ts";
import { sessionCommands } from "./sessions.ts";

const ADDRESS = `${GAME}/tech`;
const HARNESS = ["--harness", "pi-roam"];
const OPERATOR_ENV = {};
const TECH_ENV = { CLAUDE_CODE_SESSION_ID: TECH };
const ART_ENV = { CODEX_THREAD_ID: ART };

/** The store fixture, whose Pi Roam server, tmux and processes are simulated. */
function setup() {
  const { base, layout, root } = storeFixture();
  const path = join(root, "coordination-kit.json");
  const config = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...config, launch: { tmuxSessionSuffix: "fixture" } }));
  for (const project of Object.values(layout.config.projects)) {
    mkdirSync(resolve(root, project.path), { recursive: true });
  }
  const entry = join(base, "cli.js");
  writeFileSync(entry, "");
  const { piRoam, roam } = fakePiRoam();
  const scheduled: string[] = [];
  const faults: { tmux?: string } = {};
  const system = {
    panes: () => [],
    piRoam,
    piRoamStart: () => undefined,
    processes: () => [],
    tmux: (args: string[]) => {
      if (args[0] === "run-shell") {
        if (faults.tmux !== undefined) {
          throw new Error(faults.tmux);
        }
        scheduled.push(args.at(-1)!);
      }
      return "";
    },
    updateHarness: async () => undefined,
  };
  const commands = { ...sessionCommands(system), close: closeCommand(system) };
  const run = async (name: keyof typeof commands, args: string[], env: object = TECH_ENV) => {
    let out = "";
    let err = "";
    const io = {
      cwd: base,
      entry,
      env: { HOME: base, PATH: process.env.PATH, ...env },
      err: (line: string) => (err += line),
      format: "json" as const,
      out: (line: string) => (out += line),
    };
    const code = await commands[name](io, root, args);
    return { code, err, json: out ? JSON.parse(out) : null };
  };
  const cli = (env: object) => cliAt(root, base, { HOME: base, PATH: process.env.PATH, ...env });
  const start = (env: object = TECH_ENV, ...args: string[]) =>
    run("sessionStart", [ADDRESS, ...HARNESS, "--task", "Count the files.", ...args], env);
  const stop = (address: string) => run("sessionStop", [address, ...HARNESS], OPERATOR_ENV);
  const addresses = () => readRegistry(layout).sessions.map((session) => session.address);
  /** The recorded send of the message ID. */
  const sentAs = (id: string) =>
    withStore(layout, (store) =>
      store.events({ kinds: ["msg.sent"] }).find(({ payload }) => payload.id === id),
    )!;
  /** The environment of the session at ADDRESS. */
  const own = (address: string) => ({
    PI_ROAM_SESSION_ID: readRegistry(layout).sessions.find(
      (session) => session.address === address,
    )!.conversation,
  });
  return {
    addresses,
    base,
    cli,
    faults,
    layout,
    own,
    roam,
    root,
    run,
    scheduled,
    sentAs,
    start,
    stop,
  };
}

it.each([
  [["--task", "x"], "--task needs --harness and one ADDRESS"],
  [[ADDRESS, "--task", "x"], "--task needs --harness and one ADDRESS"],
  [[...HARNESS, "--task", "x"], "--task needs --harness and one ADDRESS"],
  [[ADDRESS, GAME, ...HARNESS, "--task", "x"], "--task needs --harness and one ADDRESS"],
  [[ADDRESS, ...HARNESS, "--task", "x", "--task-file", "y"], "give one of --task and --task-file"],
  [[ADDRESS, ...HARNESS, "--task", "x", "--lead"], "--task cannot be combined with --lead"],
  [[ADDRESS, "--harness", "vibe", "--task", "x"], "--task cannot use vibe"],
  [[ADDRESS, ...HARNESS, "--task-file", "missing"], "--task-file cannot be read (ENOENT)"],
  [[ADDRESS, ...HARNESS, "--task-file", "blank"], "the task is blank"],
])("refuses %j before it starts anything", async (args, message) => {
  const { addresses, base, roam, run } = setup();
  writeFileSync(join(base, "blank"), " \n");
  const before = addresses();
  const { code, err } = await run("sessionStart", args);
  expect([code, err]).toEqual([EXIT_USAGE, expect.stringContaining(message)]);
  expect([addresses(), roam.sessions.size]).toEqual([before, 0]);
});

it("refuses a task that no message can carry, and one for a task", async () => {
  const { roam, run, start } = setup();
  // The body has the ending as well.
  const long = await run("sessionStart", [ADDRESS, ...HARNESS, "--task", "x".repeat(1024 * 1024)]);
  expect([long.code, long.err]).toEqual([EXIT_REFUSED, expect.stringContaining("body-too-large")]);
  expect(roam.sessions.size).toBe(0);
  expect((await start()).code).toBe(EXIT_OK);
  const nested = await run("sessionStart", [`${ADDRESS}/task-1`, ...HARNESS, "--task", "x"]);
  expect([nested.code, nested.err]).toEqual([
    EXIT_REFUSED,
    expect.stringContaining(`${ADDRESS}/task-1 is a one-off session; give its role`),
  ]);
});

it("sends the task from the calling session, and from the operator in a shell", async () => {
  const { base, run, sentAs, start } = setup();
  const own = await start();
  expect(own.json.problems).toEqual([]);
  expect(own.json.sessions).toMatchObject([
    { action: "created", address: `${ADDRESS}/task-1`, task: expect.any(String) },
  ]);
  const mine = sentAs(own.json.sessions[0].task);
  expect([mine.actor.address, mine.payload.to]).toEqual([ADDRESS, `${ADDRESS}/task-1`]);
  expect(mine.payload.body).toMatch(/^Count the files\.\n\n.*\n1\. Send the result to the sender/u);

  // PROJECT is the default role, and a file carries the task as well.
  writeFileSync(join(base, "task.md"), "List the maps.\n");
  const args = [GAME, ...HARNESS, "--task-file", "task.md"];
  const shell = await run("sessionStart", args, OPERATOR_ENV);
  const [session] = shell.json.sessions;
  expect(session.address).toMatch(/\/task-2$/u);
  const role = session.address.replace(/\/task-2$/u, "");
  const sent = sentAs(session.task);
  expect([sent.actor.address, sent.payload.to]).toEqual([OPERATOR, session.address]);
  expect(sent.payload.body).toMatch(/^List the maps\.\n/u);
  expect(sent.payload.body).toContain(` msg send --to ${role} --body TEXT`);
});

it("ends a task that its own session or another one closes, and never reuses its number", async () => {
  const { addresses, cli, own, run, scheduled, start, stop } = setup();
  const [first, second] = [await start(), await start(OPERATOR_ENV)];
  const [one, two] = [first, second].map(({ json }) => json.sessions[0]);
  expect([one.address, two.address]).toEqual([`${ADDRESS}/task-1`, `${ADDRESS}/task-2`]);
  scheduled.length = 0;

  // A session of another role may not close it.
  expect((await run("close", [one.task], ART_ENV)).code).toBe(EXIT_REFUSED);
  expect((await stop(one.address)).json.sessions[0].removed).toBeUndefined();
  expect(scheduled).toEqual([]);

  expect((await run("close", [one.task], own(one.address))).code).toBe(EXIT_OK);
  expect((await run("close", [two.task], OPERATOR_ENV)).code).toBe(EXIT_OK);
  expect(scheduled).toEqual([
    expect.stringContaining(` session stop ${one.address} --harness pi-roam `),
    expect.stringContaining(` session stop ${two.address} --harness pi-roam `),
  ]);
  for (const { address } of [one, two]) {
    // eslint-disable-next-line no-await-in-loop
    const { code, json } = await stop(address);
    expect([code, json.sessions[0].removed]).toEqual([EXIT_OK, true]);
  }
  expect(addresses().filter((address) => address.includes("/task-"))).toEqual([]);
  expect((await start()).json.sessions[0].address).toBe(`${ADDRESS}/task-3`);

  // Its address took no message after it.
  const late = await cli(TECH_ENV)("msg", "send", "--to", one.address, "--body", "Late.");
  expect([late.code, late.err]).toEqual([EXIT_REFUSED, expect.stringContaining("session-missing")]);
});

it("names an ended session by its address in the history", async () => {
  const { base, cli, own, root, run, start, stop } = setup();
  const { address, task } = (await start(OPERATOR_ENV)).json.sessions[0];
  await cli(own(address))("msg", "list");
  await cli(own(address))("msg", "send", "--to", ADDRESS, "--body", "12 files.");
  await run("close", [task], own(address));
  expect((await stop(address)).json.sessions[0].removed).toBe(true);
  const text = await textAt(root, base, { HOME: base })("msg", "history", ADDRESS, address);
  const lines = text.split("\n").map((line) => line.replace(/^- \S+ /u, ""));
  expect(lines).toContain(`${OPERATOR} sent ${task} to ${address}`);
  expect(lines).toContain(`${address} closed ${task}`);
  expect(lines).toContainEqual(
    expect.stringMatching(new RegExp(`^${address} took .*${task}`, "u")),
  );
  // The result line, as the guide shows it.
  const [, shown] = /says `(PROJECT\/task-3 [^`]+)`/u.exec(USE_INSTRUCTIONS)!;
  const result = shown!
    .replace(/ADDRESS$/u, ADDRESS)
    .replace(" ID ", " \\S+ ")
    .replace("PROJECT/task-3", address);
  expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^${result}$`, "u")));
});

it("closes the task with a warning when its stop cannot be scheduled", async () => {
  const { cli, faults, run, start } = setup();
  const { address, task } = (await start()).json.sessions[0];
  faults.tmux = "no server";
  const { code, err, json } = await run("close", [task], OPERATOR_ENV);
  expect([code, json.message.state]).toEqual([EXIT_OK, "closed"]);
  expect(err).toMatch(/^coordination-kit: warning: .*no server/u);
  expect(err).toContain(`Run session stop ${address} --harness pi-roam\n`);
  expect((await cli(OPERATOR_ENV)("msg", "show", task)).code).toBe(EXIT_OK);
});

it("gives a task none of the role's messages, lead or work", async () => {
  const { base, cli, own, root, run, start } = setup();
  const { address } = (await start()).json.sessions[0];
  const send = await cli(OPERATOR_ENV)("msg", "send", "--to", ADDRESS, "--body", "For the role.");
  expect(send.code).toBe(EXIT_OK);
  const list = await cli(own(address))("msg", "list");
  expect(list.code, list.err).toBe(EXIT_OK);
  expect(list.out).toContain("Count the files.");
  expect(list.out).not.toContain("For the role.");
  // It can ask the user, and the answer reaches it.
  const asked = [
    "question",
    "open",
    "q-maps",
    "--title",
    "Which?",
    "--option",
    "A",
    "--option",
    "B",
  ];
  const opened = await cli(own(address))(...asked);
  expect(opened.code, opened.err).toBe(EXIT_OK);
  expect(opened.json).toMatchObject({ question: { address } });
  const attention = async () => (await cli(OPERATOR_ENV)("status", ADDRESS)).json!.pendingQuestions;
  expect(await attention()).toMatchObject([{ address }]);
  const answered = await cli(OPERATOR_ENV)("question", "answer", "q-maps", "--text", "A");
  expect(answered.code, answered.err).toBe(EXIT_OK);
  const join = await cli({ CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000ea" })(
    "session",
    "join",
    address,
  );
  expect([join.code, join.err]).toEqual([
    EXIT_REFUSED,
    expect.stringContaining(`is a one-off session; join its role, ${ADDRESS}`),
  ]);
  // It is listed with its role, and by its own address.
  const text = await textAt(root, base, { HOME: base })("session", "list", ADDRESS);
  expect(text).toMatch(/^1 role\n/u);
  for (const target of [ADDRESS, address]) {
    // eslint-disable-next-line no-await-in-loop
    const listed = await cli(OPERATOR_ENV)("session", "list", target);
    expect(listed.out, target).toContain(address);
    // eslint-disable-next-line no-await-in-loop
    const status = await cli(OPERATOR_ENV)("status", target);
    expect(status.out, target).toContain(address);
    expect(listed.json, target).toMatchObject({
      roles: expect.arrayContaining([
        expect.objectContaining({ address, sessions: [expect.objectContaining({ lead: false })] }),
      ]),
    });
    expect(status.json, target).toMatchObject({
      sessions: expect.arrayContaining([expect.objectContaining({ address, lead: false })]),
    });
  }
  const lead = await cli(OPERATOR_ENV)("session", "lead", address, ...HARNESS);
  expect([lead.code, lead.err]).toEqual([EXIT_REFUSED, expect.stringContaining("has no lead")]);
  // What a removed task left open still shows with its role.
  await cli(own(address))(...asked.with(2, "q-later"));
  await run("sessionStop", [address, ...HARNESS, "--now"], OPERATOR_ENV);
  const removed = await cli(OPERATOR_ENV)("session", "remove", address, ...HARNESS);
  expect(removed.code, removed.err).toBe(EXIT_OK);
  expect(await attention()).toMatchObject([{ address, id: "q-later" }]);
});

it("lets any session remove a stopped task, but no other session of another role", async () => {
  const { addresses, cli, run, start } = setup();
  const { address } = (await start(ART_ENV)).json.sessions[0];
  await run("sessionStop", [address, ...HARNESS], ART_ENV);
  const removed = await cli(ART_ENV)("session", "remove", address, ...HARNESS);
  expect(removed.code, removed.err).toBe(EXIT_OK);
  expect(removed.json).toMatchObject({ address, lead: null });
  expect(addresses()).not.toContain(address);
  const other = await cli(ART_ENV)("session", "remove", ADDRESS);
  expect([other.code, other.err]).toEqual([
    EXIT_REFUSED,
    expect.stringContaining("caller-unauthorized"),
  ]);
});

it("removes only the registration that was stopped", async () => {
  const { addresses, layout, root, start } = setup();
  const { address } = (await start()).json.sessions[0];
  const io = { cwd: root, env: { HOME: root }, err: () => undefined, out: () => undefined };
  const { removeStopped, sessionList } = coordinationOf(io, root);
  const entry = Object.values(sessionList().sessions).find(
    (session) => session.address === address,
  )!;
  for (const other of [{ conversation: ART }, { address: ADDRESS }]) {
    // eslint-disable-next-line no-await-in-loop
    await expect(removeStopped({ ...entry, ...other })).rejects.toMatchObject({
      code: "registry-conflict",
    });
  }
  expect(addresses()).toContain(address);
  expect(withStore(layout, (store) => store.events({ kinds: ["session.left"] }))).toEqual([]);
  await removeStopped(entry);
  expect(addresses()).not.toContain(address);
});

it("refuses to change the names of a project while a task of it is open", async () => {
  const { cli, run, start } = setup();
  await start();
  const single = ["game-coordinator", ...HARNESS, "--task", "x"];
  expect((await run("sessionStart", single)).json.sessions[0].address).toBe(
    "game-coordinator/task-1",
  );
  const operator = cli(OPERATOR_ENV);
  for (const args of [
    ["project", "rename", GAME, "dog-walks"],
    ["role", "rename", ADDRESS, `${GAME}/code`],
    ["role", "remove", `${GAME}/art`],
    ["role", "add", "game-coordinator/qa"],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const { code, err } = await operator(...args);
    expect([args, code, err]).toEqual([args, EXIT_REFUSED, expect.stringContaining("task-open")]);
    expect(err).toContain(
      `session stop ${args[2]!.startsWith("game-") ? "game-coordinator" : ADDRESS}/task-1`,
    );
  }
});

it("reserves the names of one-off sessions", async () => {
  const { cli } = setup();
  const operator = cli(OPERATOR_ENV);
  for (const args of [
    ["role", "add", `${GAME}/task-7`],
    ["role", "rename", ADDRESS, `${GAME}/task-7`],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const { code, err } = await operator(...args);
    expect([args, code, err]).toEqual([
      args,
      EXIT_REFUSED,
      expect.stringContaining(`${args.at(-1)!.split("/")[1]} is the name of a one-off session`),
    ]);
  }
});
