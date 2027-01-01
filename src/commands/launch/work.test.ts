// One-off sessions for work items from the command line to the store, with the harness simulated.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { expect, it, vi } from "vitest";

import { runningClient } from "../../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { OPERATOR } from "../../core/address.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { virtualClock } from "../../launch/testing/clock.ts";
import { fakePiRoam } from "../../launch/testing/piRoam.ts";
import { readRegistry } from "../../registry/store.ts";
import * as wakes from "../../store/messages/service.ts";
import { withStore } from "../../store/testStore.ts";
import { cliAt, textAt } from "../../testCli.ts";
import * as journalSync from "../../work/journalSync.ts";
import * as live from "../../work/live.ts";
import { ADDRESSES, commit, GAME, IDS, KIT, kitFixture, workFile } from "../../work/testLive.ts";
import { closeCommand } from "../store/messages.ts";
import { USE_INSTRUCTIONS } from "../useInstructions.ts";
import { workClose, workDrop, workTake } from "../work.ts";
import { workSync } from "../workJournal.ts";
import * as itemStart from "./itemStart.ts";
import { sessionCommands } from "./sessions.ts";

// The wait of one second before a wake is tried again passes at once.
vi.mock("node:timers/promises", async (original) => {
  const timers = await original<typeof import("node:timers/promises")>();
  const setTimeout: typeof timers.setTimeout = (ms, ...rest) =>
    timers.setTimeout(ms === 1_000 ? 0 : ms, ...rest);
  return { ...timers, setTimeout };
});

const HARNESS = ["--harness", "pi-roam"];
const ITEM = `${KIT}:sk-0001`;
const ADDRESS = `${KIT}/sk-0001`;
const OPERATOR_ENV = {};
const KIT_ENV = { CLAUDE_CODE_SESSION_ID: IDS.kit };
const ART_ENV = { CLAUDE_CODE_SESSION_ID: IDS.art };

/** The work fixture with a Pi Roam server and a `tmux` that only records its calls. */
function setup() {
  const fixture = kitFixture();
  const { base, root } = fixture;
  const layout = loadLayout(root);
  const entry = join(base, "cli.js");
  writeFileSync(entry, "");
  const bin = join(base, "bin");
  const log = join(base, "tmux.log");
  mkdirSync(bin);
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\nprintf '%s\\n' "$*" >>'${log}'\n`);
  chmodSync(join(bin, "tmux"), 0o755);
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
  const { piRoam, roam } = fakePiRoam();
  const { now, sleep } = virtualClock();
  const system = {
    now,
    panes: () => [],
    piRoam,
    piRoamStart: () => undefined,
    processes: () => [],
    sleep,
    updateHarness: async () => undefined,
  };
  const commands = {
    ...sessionCommands(system),
    close: workClose,
    closeMessage: closeCommand(system),
    drop: workDrop,
    sync: workSync,
    take: workTake,
  };
  const run = async (name: keyof typeof commands, args: string[], env: object = OPERATOR_ENV) => {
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
  const start = (env: object = OPERATOR_ENV, ...args: string[]) =>
    run("sessionStart", [KIT, ...HARNESS, "--work", ITEM, ...args], env);
  const sessions = () => readRegistry(layout).sessions;
  const addresses = () => sessions().map(({ address }) => address);
  return {
    ...fixture,
    addresses,
    cli: (env: object) => cliAt(root, base, { HOME: base, PATH: process.env.PATH, ...env }),
    layout,
    /** The environment of the one-off session. */
    own: (address = ADDRESS) => ({
      PI_ROAM_SESSION_ID: sessions().find((session) => session.address === address)!.conversation,
    }),
    roam,
    run,
    /** The detached stops so far. */
    scheduled: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter((line) => line.startsWith("run-shell ") && line.includes(" session stop "))
        : [],
    /** The messages that the store recorded for ADDRESS. */
    sent: (address = ADDRESS) =>
      withStore(layout, (store) =>
        store.events({ kinds: ["msg.sent"] }).filter(({ payload }) => payload.to === address),
      ),
    start,
    /** Set the item done on the default branch. */
    done: () =>
      commit(fixture.kit, "Finish", {
        "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
      }),
  };
}

it.each([
  [["--work", ITEM], "--work needs --harness and one ADDRESS"],
  [[KIT, "--work", ITEM], "--work needs --harness and one ADDRESS"],
  [[KIT, GAME, ...HARNESS, "--work", ITEM], "--work needs --harness and one ADDRESS"],
  [[KIT, ...HARNESS, "--work", ITEM, "--lead"], "--work cannot be combined with --lead"],
  [[KIT, ...HARNESS, "--work", ITEM, "--task", "x"], "give one of --task, --task-file and --work"],
  [[KIT, ...HARNESS, "--work", "Not An Item"], "--work must be [PROJECT:]ID"],
  [[KIT, ...HARNESS, "--reassign"], "--reassign needs --work"],
])("refuses %j as a usage error", async (args, message) => {
  const { roam, run } = setup();
  const { code, err } = await run("sessionStart", args);
  expect([code, err]).toEqual([EXIT_USAGE, expect.stringContaining(message)]);
  expect(roam.sessions.size).toBe(0);
});

it("gives the item to a session of its own, with one message", async () => {
  const { cli, own, roam, run, scheduled, sent, start } = setup();
  const { code, json } = await start(KIT_ENV);
  expect([code, json.problems]).toEqual([EXIT_OK, []]);
  expect(json.sessions).toMatchObject([
    { action: "created", address: ADDRESS, item: ITEM, task: expect.any(String) },
  ]);
  expect([...roam.sessions.values()].map(({ name }) => name)).toEqual([`${KIT}-sk-0001`]);
  const [message, ...others] = sent().filter(({ payload }) => payload.id === json.sessions[0].task);
  expect(others).toEqual([]);
  expect(message!.actor.address).toBe(KIT);
  expect(message!.payload.body).toContain(ITEM);
  expect(message!.payload.body).toContain(` msg close ${json.sessions[0].task}\``);
  // Without this, an agent whose rules tell workers not to merge leaves its branch behind.
  expect(message!.payload.body).toMatch(
    / work close \S+`: you are its main session, not a worker/u,
  );
  // The command that `work take` names next.
  const taken = await run("take", [ITEM], own());
  expect(taken.json).toMatchObject({ duplicate: true });
  expect(message!.payload.body).toContain(`\`${taken.json.next}\``);
  const shown = await cli(OPERATOR_ENV)("work", "show", ITEM);
  expect(shown.json).toMatchObject({ assignee: { harness: "pi-roam" } });
  // The close of the message ends nothing.
  expect((await run("closeMessage", [json.sessions[0].task], own())).code).toBe(EXIT_OK);
  expect(scheduled()).toEqual([]);
  const kept = await run("sessionStop", [ADDRESS, ...HARNESS]);
  expect(kept.json.sessions[0]).toMatchObject({ state: "stopped" });
  expect(kept.json.sessions[0].removed).toBeUndefined();
});

it("tells the session to get a plan approved before it builds the item, and of its review", async () => {
  const { kit, sent, start } = setup();
  commit(kit, "Plan", {
    "docs/work/sk-0001.md": workFile("sk-0001", "Item", "approved", {
      plan: "required",
      review: "required",
    }),
  });
  const { task } = (await start()).json.sessions[0];
  const body = String(sent().find(({ payload }) => payload.id === task)!.payload.body);
  expect(body).toContain(
    "It needs an approved plan before you build it. It needs a review before you close it.\n\n1. Run ",
  );
  expect(body).toContain("2. Write the approach");
  expect(body).toMatch(/\n3\. Run `.* --workspace \S+ question open --work \S+:sk-0001 --text /u);
  expect(body).toMatch(/\n4\. Once they approve it, .* --workspace \S+ work take \S+:sk-0001`/u);
  expect(body).toContain("\n5. Finish the item yourself");
  expect(body).not.toContain("worktree add");
});

it("approves a proposed item, and takes a bare ID from the project of the address", async () => {
  const { addresses, cli, run } = setup();
  const { code, json } = await run("sessionStart", [KIT, ...HARNESS, "--work", "sk-0002"]);
  expect([code, json.sessions[0].item]).toEqual([EXIT_OK, `${KIT}:sk-0002`]);
  expect(addresses()).toContain(`${KIT}/sk-0002`);
  const shown = await cli(OPERATOR_ENV)("work", "show", `${KIT}:sk-0002`);
  expect(shown.json).toMatchObject({ record: { state: "started" } });
});

it("refuses before it creates or assigns anything", async () => {
  const { addresses, cli, kit, layout, roam, run, start } = setup();
  commit(kit, "Add", { "docs/work/task-0001.md": workFile("task-0001", "Task", "approved") });
  const before = addresses();
  const refused = async (args: string[], env: object, ...parts: string[]) => {
    const { code, err } = await run("sessionStart", args, env);
    expect(code, err).toBe(EXIT_REFUSED);
    for (const part of parts) {
      expect(err).toContain(part);
    }
    expect([addresses(), roam.sessions.size]).toEqual([before, 0]);
  };
  await refused(
    [`${GAME}/art`, ...HARNESS, "--work", ITEM],
    OPERATOR_ENV,
    "owner-mismatch",
    `session start ${KIT} --harness pi-roam --work ${ITEM}`,
  );
  await refused([KIT, ...HARNESS, "--work", "sk-0003"], OPERATOR_ENV, "work-not-open");
  await refused([KIT, ...HARNESS, "--work", "sk-0009"], OPERATOR_ENV, "work-file-missing");
  await refused([KIT, ...HARNESS, "--work", "task-0001"], OPERATOR_ENV, "name-reserved");
  await refused([KIT, ...HARNESS, "--work", ITEM], ART_ENV, "caller-unauthorized");

  // The operator starts it, so the role's own session has to be asked first.
  await runningClient(layout, KIT);
  expect((await run("take", [ITEM], KIT_ENV)).code).toBe(EXIT_OK);
  await refused([KIT, ...HARNESS, "--work", ITEM], OPERATOR_ENV, "work-taken", "--reassign");
  const taken = await start(OPERATOR_ENV, "--reassign");
  expect([taken.code, taken.json.problems]).toEqual([EXIT_OK, []]);
  const shown = await cli(OPERATOR_ENV)("work", "show", ITEM);
  expect(shown.json).toMatchObject({
    assignee: { session: ADDRESS.replace("/", "-") },
    previous: [{ session: KIT }],
  });
});

it("takes over an item whose session does not run", async () => {
  const { run, start } = setup();
  expect((await run("take", [ITEM], KIT_ENV)).code).toBe(EXIT_OK);
  const { code, json } = await start();
  expect([code, json.sessions[0].item]).toEqual([EXIT_OK, ITEM]);
});

it("sends one message however often the command is repeated, with --model too", async () => {
  const { addresses, cli, own, roam, run, sent, start } = setup();
  const first = await start(OPERATOR_ENV, "--model", "a-model");
  const again = await start(OPERATOR_ENV, "--model", "a-model");
  expect([again.code, again.err]).toEqual([EXIT_OK, ""]);
  expect(again.json.sessions[0].task).toBe(first.json.sessions[0].task);
  const works = () =>
    sent().filter(({ payload }) => String(payload.body).includes("You have the work item"));
  expect([works().length, roam.sessions.size]).toEqual([1, 1]);
  expect(addresses().filter((address) => address === ADDRESS)).toHaveLength(1);
  // A new take after a drop is a new message.
  expect((await run("drop", [ITEM], own())).code).toBe(EXIT_OK);
  expect((await start()).code).toBe(EXIT_OK);
  expect(works()).toHaveLength(2);
  // The session did not read the earlier one, which closes.
  const { messages } = (await cli(own())("msg", "list")).json as {
    messages: { id: string; item: string | null }[];
  };
  expect(messages.filter(({ item }) => item === ITEM).map(({ id }) => id)).toEqual([
    works()[1]!.payload.id,
  ]);
});

it("ends the session when it closes or drops the item, and when another session takes it", async () => {
  for (const end of ["close", "drop", "take"] as const) {
    const { addresses, done, own, run, scheduled, start } = setup();
    // eslint-disable-next-line no-await-in-loop
    expect((await start()).code).toBe(EXIT_OK);
    if (end === "close") {
      done();
    }
    // eslint-disable-next-line no-await-in-loop
    const ended = await (end === "take"
      ? run("take", [ITEM, "--reassign"], KIT_ENV)
      : run(end, [ITEM], own()));
    expect([end, ended.code, ended.err]).toEqual([end, EXIT_OK, ""]);
    expect(scheduled()).toEqual([
      expect.stringMatching(
        new RegExp(`COORDINATION_KIT_DETACHED=while-finished .* session stop ${ADDRESS} `, "u"),
      ),
    ]);
    // eslint-disable-next-line no-await-in-loop
    const stopped = await run("sessionStop", [ADDRESS, ...HARNESS]);
    expect([end, stopped.json.sessions[0].removed]).toEqual([end, true]);
    expect(addresses()).not.toContain(ADDRESS);
  }
});

it("ends the session that a start for another harness takes the item from", async () => {
  const { layout, run, scheduled, start } = setup();
  await start();
  const held = readRegistry(layout).sessions.find(({ address }) => address === ADDRESS)!;
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  const next = await run("sessionStart", [KIT, "--harness", "claude", "--work", ITEM]);
  // The simulated Claude never comes up, but the session exists and has the item.
  expect(next.code).toBe(EXIT_INVALID);
  expect(next.json.sessions[0]).toMatchObject({ address: ADDRESS, harness: "claude", item: ITEM });
  expect(scheduled()).toEqual([expect.stringContaining(` session stop ${ADDRESS} ${HARNESS[0]}`)]);
  const removed = await run("sessionStop", [ADDRESS, ...HARNESS]);
  expect(removed.json.sessions[0].removed).toBe(true);
  expect(readRegistry(layout).sessions.map(({ name }) => name)).not.toContain(held.name);
});

it("does not end a session that another command leaves its item", async () => {
  const { own, run, scheduled, start } = setup();
  await start();
  expect((await run("take", [ITEM], own())).code).toBe(EXIT_OK);
  expect((await run("take", [`${KIT}:sk-0002`], KIT_ENV)).code).toBe(EXIT_OK);
  expect((await run("take", [ITEM], ART_ENV)).code).toBe(EXIT_REFUSED);
  expect(scheduled()).toEqual([]);
});

it("ends a session that an earlier stop missed, whichever item the next command changes", async () => {
  const { base, run, scheduled, start } = setup();
  await start();
  const tmux = join(base, "bin/tmux");
  const working = readFileSync(tmux, "utf8");
  writeFileSync(tmux, "#!/bin/sh\nexit 1\n");
  await run("drop", [ITEM]);
  writeFileSync(tmux, working);
  expect((await run("take", [`${KIT}:sk-0002`], KIT_ENV)).err).toBe("");
  expect(scheduled()).toEqual([expect.stringContaining(` session stop ${ADDRESS} `)]);
});

it("warns with the command to run when it cannot tell which sessions are finished", async () => {
  const { run, scheduled, start } = setup();
  await start();
  const read = vi.spyOn(itemStart, "itemLosers").mockRejectedValue(new Error("the store is busy"));
  const { code, err, json } = await run("drop", [ITEM]);
  expect([code, json.duplicate, scheduled()]).toEqual([EXIT_OK, false, []]);
  expect(err).toMatch(/^coordination-kit: warning: .*the store is busy/u);
  expect(err).toContain(`session stop ${ADDRESS} --harness pi-roam\n`);
  read.mockRestore();
  await run("take", [`${KIT}:sk-0002`], KIT_ENV);
  expect(scheduled()).toHaveLength(1);
});

it("reports the item that the session has when what follows its assignment fails", async () => {
  const { cli, start } = setup();
  const wake = vi.spyOn(wakes, "wakeOneOff").mockRejectedValue(new Error("no wake"));
  const sync = vi.spyOn(journalSync, "syncAfter").mockRejectedValue(new Error("no sync"));
  const { json } = await start();
  // Another session at the address, which had the item before, could hide what this one's wake did.
  const session = ADDRESS.replace("/", "-");
  expect(wake).toHaveBeenCalledWith(expect.anything(), { address: ADDRESS, session });
  wake.mockRestore();
  sync.mockRestore();
  expect(json.sessions[0]).toMatchObject({ item: ITEM, task: expect.any(String) });
  expect(json.problems).toMatchObject([
    { code: "work-not-synced", message: expect.stringContaining("no sync. Run work sync") },
    { code: "session-not-woken", message: expect.stringContaining("no wake. Run the same") },
  ]);
  const shown = await cli(OPERATOR_ENV)("work", "show", ITEM);
  expect(shown.json).toMatchObject({ assignee: { harness: "pi-roam" } });
});

it("wakes the session again when its first wake fails", async () => {
  const { start } = setup();
  const wake = vi.spyOn(wakes, "wakeOneOff").mockRejectedValueOnce(new Error("no wake"));
  const { problems } = (await start()).json;
  expect(wake).toHaveBeenCalledTimes(2);
  wake.mockRestore();
  expect(problems).toEqual([]);
});

it("reports a session that its wake cannot reach, and none that sees the message later", async () => {
  const { layout, start } = setup();
  const name = ADDRESS.replace("/", "-");
  const problems = async () => (await start()).json.problems;
  // Its client has not connected yet, and then the wake service is down.
  expect(await problems()).toEqual([]);
  await runningClient(layout, name);
  const service = process.env.COORDINATION_KIT_SERVICE_SOCKET;
  vi.stubEnv("COORDINATION_KIT_SERVICE_SOCKET", join(layout.root, "none.sock"));
  expect(await problems()).toEqual([]);
  vi.stubEnv("COORDINATION_KIT_SERVICE_SOCKET", service);
  rmSync(wakeFilePath(layout, name), { force: true });
  mkdirSync(wakeFilePath(layout, name));
  expect(await problems()).toMatchObject([
    { code: "session-not-woken", message: expect.stringContaining("Run the same command again") },
  ]);
  rmSync(wakeFilePath(layout, name), { recursive: true });
  expect(await problems()).toEqual([]);
});

it.each(["close", "drop", "take"] as const)(
  "closes the message about the item when a %s takes the item away",
  async (end) => {
    const { cli, done, own, run, start } = setup();
    const { task } = (await start()).json.sessions[0];
    if (end === "close") {
      done();
    }
    const ended = await (end === "take"
      ? run("take", [ITEM, "--reassign"], KIT_ENV)
      : run(end, [ITEM]));
    expect([ended.code, ended.err]).toEqual([EXIT_OK, ""]);
    const list = await cli(own())("msg", "list");
    expect([list.code, list.out.includes(task)]).toEqual([EXIT_OK, false]);
  },
);

it("changes the item with a warning when the stop cannot be scheduled", async () => {
  const { base, run, start } = setup();
  await start();
  writeFileSync(join(base, "bin/tmux"), "#!/bin/sh\necho 'no luck' >&2\nexit 1\n");
  const { code, err, json } = await run("drop", [ITEM]);
  expect([code, json.duplicate]).toEqual([EXIT_OK, false]);
  expect(err).toMatch(/^coordination-kit: warning: .*still runs/u);
  expect(err).toContain(`Run session stop ${ADDRESS} --harness pi-roam\n`);
});

it("gets the messages to its item, and none of its role", async () => {
  const { cli, own, start } = setup();
  await start();
  const operator = cli(OPERATOR_ENV);
  expect((await operator("msg", "send", "--to", ITEM, "--body", "Leave out maps.")).code).toBe(
    EXIT_OK,
  );
  expect((await operator("msg", "send", "--to", KIT, "--body", "For the role.")).code).toBe(
    EXIT_OK,
  );
  const list = await cli(own())("msg", "list");
  expect(list.out).toContain("Leave out maps.");
  expect(list.out).not.toContain("For the role.");
  // Its own work verbs work.
  const block = await cli(own())("work", "block", ITEM, "--reason", "Waits", "--owner", KIT);
  expect(block.json).toMatchObject({ notice: { recipient: KIT } });
  const other = await cli(own())("work", "take", `${KIT}:sk-0002`);
  expect([other.code, other.err]).toEqual([
    EXIT_REFUSED,
    expect.stringContaining("works on no item but the one"),
  ]);
});

it("refuses to rename the project while the session exists", async () => {
  const { cli, start } = setup();
  await start();
  const { code, err } = await cli(OPERATOR_ENV)("project", "rename", KIT, "other-kit");
  expect([code, err]).toEqual([EXIT_REFUSED, expect.stringContaining("task-open")]);
});

it("keeps a session that never got its item, for the start that is repeated", async () => {
  const { addresses, own, run, scheduled, start } = setup();
  const give = vi.spyOn(live, "workStart").mockRejectedValue(new Error("the store is busy"));
  const failed = await start();
  give.mockRestore();
  expect(failed.json.problems).toMatchObject([{ code: "work-not-assigned" }]);
  const conversation = own();
  await run("take", [`${KIT}:sk-0002`], KIT_ENV);
  expect(scheduled()).toEqual([]);
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  expect(addresses()).toContain(ADDRESS);
  expect((await start()).json.sessions[0]).toMatchObject({ address: ADDRESS, item: ITEM });
  expect(own()).toEqual(conversation);
});

it("does not take a new session for the one of its name that had the item", async () => {
  const { addresses, cli, own, run, scheduled, start } = setup();
  await start();
  await run("drop", [ITEM], own());
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  expect(addresses()).not.toContain(ADDRESS);
  const give = vi.spyOn(live, "workStart").mockRejectedValue(new Error("the store is busy"));
  await start();
  give.mockRestore();
  const before = scheduled().length;
  await run("take", [`${KIT}:sk-0002`], KIT_ENV);
  expect(scheduled()).toHaveLength(before);
  expect((await run("sessionStop", [ADDRESS, ...HARNESS])).json.sessions[0].removed).toBe(
    undefined,
  );
  const removed = await cli(OPERATOR_ENV)("session", "remove", ADDRESS);
  expect([removed.code, addresses().includes(ADDRESS)]).toEqual([EXIT_OK, false]);
});

it("ends the session also when its own repeated start is refused, and after a prune", async () => {
  const { cli, done, own, run, scheduled, start } = setup();
  await start();
  done();
  const close = vi.spyOn(itemStart, "itemLosers").mockRejectedValue(new Error("the store is busy"));
  expect((await run("close", [ITEM], own())).code).toBe(EXIT_OK);
  close.mockRestore();
  expect(scheduled()).toEqual([]);
  expect((await cli(OPERATOR_ENV)("store", "prune")).code).toBe(EXIT_OK);
  expect((await start()).code).toBe(EXIT_REFUSED);
  expect(scheduled()).toEqual([expect.stringContaining(` session stop ${ADDRESS} `)]);
  const stopped = await run("sessionStop", [ADDRESS, ...HARNESS]);
  expect(stopped.json.sessions[0].removed).toBe(true);
});

it("gives the item back to a session that lost it", async () => {
  const { own, run, scheduled, start } = setup();
  await start();
  const before = own();
  await run("take", [ITEM, "--reassign"], KIT_ENV);
  expect(scheduled()).toHaveLength(1);
  const again = await start(OPERATOR_ENV, "--reassign");
  expect([again.json.problems, own()]).toEqual([[], before]);
  expect(scheduled()).toHaveLength(1);
  const kept = await run("sessionStop", [ADDRESS, ...HARNESS]);
  expect(kept.json.sessions[0].removed).toBeUndefined();
});

it("has a message to the item follow it, also one that a session took", async () => {
  const { cli, layout, own, run, start } = setup();
  const name = ADDRESS.replace("/", "-");
  const operator = cli(OPERATOR_ENV);
  const send = async (body: string) =>
    (
      (await operator("msg", "send", "--to", ITEM, "--body", body)).json as {
        message: { id: string; state: string };
      }
    ).message.id as string;
  const list = async (env: object) => (await cli(env)("msg", "list")).out;
  const state = async (id: string) =>
    ((await operator("msg", "show", id)).json as { message: { id: string; state: string } }).message
      .state;
  // From the role to its one-off session.
  const early = await send("Leave out maps.");
  expect(await list(KIT_ENV)).toContain("Leave out maps.");
  await start();
  await runningClient(layout, name);
  const mine = own();
  expect(await list(KIT_ENV)).not.toContain("Leave out maps.");
  expect(await list(mine)).toContain("Leave out maps.");
  // To the role while the session that has the item does not run.
  const late = await send("Add a legend.");
  expect(await state(late)).toBe("sent");
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  const waiting = await list(KIT_ENV);
  expect([waiting.includes("Leave out maps."), waiting.includes("Add a legend.")]).toEqual([
    true,
    true,
  ]);
  // The session of the role read them, and the next one-off session gets them.
  await start();
  await runningClient(layout, name);
  const again = await list(own());
  expect([again.includes("Leave out maps."), again.includes("Add a legend.")]).toEqual([
    true,
    true,
  ]);
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  await run("take", [ITEM, "--reassign"], KIT_ENV);
  expect((await run("sessionStop", [ADDRESS, ...HARNESS])).json.sessions[0].removed).toBe(true);
  expect([await state(early), await state(late)]).toEqual(["sent", "sent"]);
  const taken = await list(KIT_ENV);
  expect([taken.includes("Leave out maps."), taken.includes("Add a legend.")]).toEqual([
    true,
    true,
  ]);
  // Back to a one-off session, which closes one, and to the role when nobody has the item.
  await start(OPERATOR_ENV, "--reassign");
  await runningClient(layout, name);
  expect((await run("closeMessage", [early], own())).code).toBe(EXIT_OK);
  expect(await list(own())).toContain("Add a legend.");
  // A session may close what it read after it lost the item.
  const last = await send("Check the scale.");
  expect(await list(own())).toContain("Check the scale.");
  const former = own();
  await run("drop", [ITEM], former);
  expect((await run("closeMessage", [last], former)).code).toBe(EXIT_OK);
  await start();
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  expect((await operator("session", "remove", ADDRESS)).code).toBe(EXIT_OK);
  const shown = await operator("work", "show", ITEM);
  expect(shown.json!.assignee).toBeNull();
  expect(await list(KIT_ENV)).toContain("Add a legend.");
  expect([await state(early), await state(late)]).toEqual(["closed", "taken"]);
});

it("wakes the session that has the item for a message, and whoever gets the item next", async () => {
  const { cli, layout, run, start } = setup();
  await start();
  await runningClient(layout, ADDRESS.replace("/", "-"));
  const operator = cli(OPERATOR_ENV);
  const args = ["msg", "send", "--to", ITEM, "--key", "one", "--body", "Leave out maps."];
  const sent = (await operator(...args)).json as { message: { id: string } };
  const wakes = () =>
    withStore(layout, (store) =>
      store.index
        .rows("message_wakes")
        .filter(({ message_id }) => message_id === sent.message.id)
        .map(({ wake_id }) => store.index.get("wakes", [wake_id as string])!.address),
    );
  expect(wakes()).toEqual([ADDRESS]);
  // A repeated send to it wakes no more.
  expect((await operator(...args)).json).toMatchObject({ duplicate: true });
  expect(wakes()).toEqual([ADDRESS]);
  await run("drop", [ITEM]);
  expect(wakes()).toEqual([ADDRESS, KIT]);
  // Its first wake still stands, because it did not read since.
  await start();
  expect(wakes()).toEqual([ADDRESS, KIT]);
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  // A new message to its item does not wait for it.
  const late = (await operator("msg", "send", "--to", ITEM, "--body", "Add a legend.")).json;
  expect(late).toMatchObject({ wake: { evidence: { reason: "session-not-running" } } });
  const refused = (late as { wake: { evidence: { wake: string } } }).wake.evidence.wake;
  expect(withStore(layout, (store) => store.index.get("wakes", [refused])!.address)).toBe(KIT);
  await operator("session", "remove", ADDRESS);
  // The wakes for the new message and for the removal are for the first one too.
  expect(wakes()).toEqual([ADDRESS, KIT, KIT, KIT]);
});

it("refuses no wake for a message that the session of its item got, in a role without another", async () => {
  const { cli, layout, start } = setup();
  await start();
  await runningClient(layout, ADDRESS.replace("/", "-"));
  const operator = cli(OPERATOR_ENV);
  await operator("session", "remove", KIT);
  const send = async (to: string) =>
    (await operator("msg", "send", "--to", to, "--body", "Leave out maps.")).json as {
      message: { id: string };
    };
  const wakes = ({ message }: { message: { id: string } }) =>
    withStore(layout, (store) =>
      store.index
        .rows("message_wakes")
        .filter(({ message_id }) => message_id === message.id)
        .map(({ wake_id }) => store.index.get("wakes", [wake_id as string])!.address),
    );
  expect(wakes(await send(ITEM))).toEqual([ADDRESS]);
  // One for the role itself still says that nobody reads it.
  expect(wakes(await send(KIT))).toEqual([KIT]);
});

it("names an ended session by its address in the history", async () => {
  const { base, cli, own, root, run, start } = setup();
  const { task } = (await start()).json.sessions[0];
  await cli(own())("msg", "list");
  await run("closeMessage", [task], own());
  await run("drop", [ITEM], own());
  await cli(own())("msg", "send", "--to", ADDRESSES.kit, "--body", "Stopped early.");
  await run("sessionStop", [ADDRESS, ...HARNESS]);
  const text = await textAt(root, base, { HOME: base })("msg", "history", ADDRESS);
  const lines = text.split("\n").map((line) => line.replace(/^- \S+ /u, ""));
  expect(lines).toContain(`${OPERATOR} sent ${task} to ${ADDRESS}`);
  expect(lines).toContain(`${ADDRESS} closed ${task}`);
  expect(lines).toContainEqual(
    expect.stringMatching(new RegExp(`^${ADDRESS} took .*${task}`, "u")),
  );
  // The result line of an ended session, as the guide shows it.
  const [, shown] = /says `(PROJECT\/task-3 [^`]+)`/u.exec(USE_INSTRUCTIONS)!;
  const result = shown!
    .replace(/ADDRESS$/u, KIT)
    .replace(" ID ", " \\S+ ")
    .replace("PROJECT/task-3", ADDRESS);
  expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^${result}$`, "u")));
  expect(text).not.toContain(`${KIT}-sk-0001`);
});
