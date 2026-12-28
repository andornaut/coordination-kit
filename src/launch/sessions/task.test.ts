import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import type { Harness } from "../../registry/schema.ts";
import { command } from "../testing/command.ts";
import { callsOf, role } from "../testing/coordinationKit.ts";
import { codes, id, workspace } from "../testing/workspace.ts";
import { runRestart } from "./restart.ts";
import { runStart } from "./start.ts";
import { runStop } from "./stop.ts";
import { endTasks } from "./task.ts";

const start = command(runStart);
const stop = command(runStop);
const restart = command(runRestart);

/** The detached stops that TMUX-CALLS schedule. */
const stops = (tmuxCalls: string[][]) =>
  tmuxCalls.filter((args) => args[0] === "run-shell" && args.at(-1)!.includes(" session stop "));

/** A project with one role, `ada`, and one with several, both with a running session of HARNESS. */
async function world(t: TestContext, harness: Harness = "codex") {
  const found = workspace(t, (dir) => [
    role("ada", { cwd: join(dir, "ada") }),
    role("game/art", { cwd: join(dir, "game") }),
    role("game/tech", { cwd: join(dir, "game") }),
  ]);
  const started = await found.run(start, "ada", "game/art", "--harness", harness);
  assert.equal(started.code, 0, JSON.stringify(started.report.problems));
  const bodies: { id: string; session: string; caller: string; operator: string }[] = [];
  found.state.tasked = ({ body, id: message, session }) =>
    bodies.push({ caller: body(true), id: message, operator: body(false), session });
  const task = async (address: string, text = "Count the files.\n"): Promise<any> =>
    runStart(found.ports, {
      addresses: [address],
      harness,
      names: [],
      root: found.root,
      task: text,
      trust: [],
    });
  const files = () => readdirSync(join(found.root, ".coordination-kit/launch/tasks"));
  const addresses = () =>
    found.state.roles.flatMap(({ address, sessions }) => sessions.map(() => address));
  return { ...found, addresses, bodies, files, task };
}

test("tasks run beside the role's session of the harness, each at an address of its own", async (t) => {
  for (const harness of ["claude", "codex", "pi", "pi-roam"] as const) {
    // eslint-disable-next-line no-await-in-loop
    const { addresses, bodies, frontends, launches, roam, state, task } = await world(t, harness);
    // eslint-disable-next-line no-await-in-loop
    const [first, second] = [await task("ada"), await task("game/art")];
    for (const report of [first, second]) {
      assert.deepEqual(report.problems, [], harness);
    }
    assert.deepEqual(addresses(), ["ada", "game/art", "ada/task-1", "game/art/task-2"]);
    assert.deepEqual(
      [first, second].map(({ sessions }) => [
        sessions.length,
        sessions[0].address,
        sessions[0].task,
      ]),
      bodies.map(({ id: message }, index) => [
        1,
        ["ada/task-1", "game/art/task-2"][index],
        message,
      ]),
    );
    assert.equal(state.roles[0]!.sessions.length, 1);
    const titles = ["ada", "game-art", "ada-task-1", "game-art-task-2"];
    if (harness === "pi-roam") {
      assert.deepEqual(
        [...roam.sessions.values()].map(({ name }) => name),
        titles,
      );
    } else {
      assert.deepEqual(
        frontends.map(({ pane }) => [pane.window, pane.tmuxSession]),
        titles.map((title) => [title, `${harness}-fixture`]),
      );
    }
    if (harness === "claude" || harness === "pi") {
      assert.match(launches().at(-1)!.at(-1)!, / --name '?game-art-task-2\b/, harness);
    }
  }
});

test("the harness of Codex names the thread of a task after it", async (t) => {
  const { ports, task } = await world(t);
  const names: string[] = [];
  const { codexThreadStart } = ports;
  ports.codexThreadStart = (socket, cwd, name, choice) => {
    names.push(name);
    return codexThreadStart!(socket, cwd, name, choice);
  };
  ports.codexThreadName = async (_socket, _thread, name) => {
    names.push(name);
    return "unchanged";
  };
  await task("game/art");
  assert.ok(names.length >= 2);
  assert.deepEqual([...new Set(names)], ["game-art-task-1"]);
});

test("the startup instructions say that a task gets no messages of its role", async (t) => {
  const { root, state, task } = await world(t);
  await task("ada");
  const { conversation } = state.roles.at(-1)!.sessions[0]!;
  const path = join(root, `.coordination-kit/launch/startup-instructions/${conversation}.md`);
  const text = readFileSync(path, "utf8");
  assert.match(text, /^You are the session ada\/task-1 \(codex\)\./);
  assert.match(text, /\nYou run a one-off task at an address of your own: /);
  assert.doesNotMatch(text, /You lead the role/);
});

test("the task says where the result goes and how it ends", async (t) => {
  const { bodies, task } = await world(t);
  await task("game/art", "Count the files.\n\n");
  const [{ caller, id: message, operator }] = bodies as [(typeof bodies)[0]];
  assert.match(caller, /^Count the files\.\n\nThis is a one-off task/);
  assert.match(caller, /Send the result to the sender of this message\./);
  assert.match(operator, / --root \S+ msg send --to game\/art --body TEXT`/);
  for (const body of [caller, operator]) {
    assert.ok(body.includes(` msg close ${message}\``));
  }
});

test("a stop keeps the session of an open task, and removes that of a closed one", async (t) => {
  const { addresses, bodies, ck, files, frontend, run, state, task } = await world(t);
  await task("ada");
  const args = ["ada/task-1", "--harness", "codex"];
  const kept = await run(stop, ...args);
  assert.deepEqual(
    [kept.report.sessions[0].state, kept.report.sessions[0].removed],
    ["stopped", undefined],
  );
  assert.ok(addresses().includes("ada/task-1"));
  // A start of everything resumes it, in a window of the same name.
  assert.equal((await run(start)).code, 0);
  assert.ok(frontend("ada-task-1").running);
  assert.equal(frontend("ada-task-1").pane.window, "ada-task-1");
  assert.deepEqual(files(), ["ada-task-1.json"]);
  const { conversation } = state.roles.at(-1)!.sessions[0]!;

  state.closed = new Set([bodies[0]!.id]);
  // A restart never removes it.
  assert.equal((await run(restart, ...args)).code, 0);
  assert.ok(addresses().includes("ada/task-1"));
  assert.equal(frontend("ada-task-1").pane.window, "ada-task-1");

  const { code, report } = await run(stop, ...args);
  assert.deepEqual([code, report.sessions[0].removed], [0, true]);
  assert.deepEqual(addresses(), ["ada", "game/art"]);
  assert.deepEqual(files(), []);
  const [removed] = callsOf(ck, "removeStopped") as any[];
  assert.deepEqual(
    [removed[0].name, removed[0].address, removed[0].conversation],
    ["ada-task-1", "ada/task-1", conversation],
  );
  assert.ok(frontend("ada").running, "the session of the role goes on");
});

test("a stop removes the session of a closed task that had crashed", async (t) => {
  const { addresses, bodies, frontend, run, state, task } = await world(t);
  await task("ada");
  frontend("ada-task-1").exit();
  state.closed = new Set([bodies[0]!.id]);
  const { report } = await run(stop, "--all");
  const found = report.sessions.find(({ address }: any) => address === "ada/task-1");
  assert.deepEqual([found.action, found.removed], ["already-stopped", true]);
  assert.deepEqual(addresses(), ["ada", "game/art"]);
});

test("the task stays with its session when its first conversation is forgotten", async (t) => {
  const { bodies, files, frontend, ports, root, run, state, task, tmuxCalls } = await world(t);
  await task("ada");
  frontend("ada-task-1").exit();
  // After more clears than the registry records.
  Object.assign(state.roles.at(-1)!.sessions[0]!, { clearedFrom: [], conversation: id(77) });
  assert.equal((await run(start, "ada")).code, 0);
  assert.deepEqual(files(), ["ada-task-1.json"]);
  assert.deepEqual(endTasks(ports, root, [bodies[0]!.id]), []);
  assert.equal(stops(tmuxCalls).length, 1);
});

test("a removal that fails is a problem, and the next stop repeats it", async (t) => {
  const { addresses, bodies, ports, run, state, task } = await world(t);
  await task("ada");
  state.closed = new Set([bodies[0]!.id]);
  const { removeStopped } = ports.coordination;
  Object.assign(ports.coordination, {
    removeStopped: async () => {
      throw new Error("the store is busy");
    },
  });
  const failed = await run(stop, "ada/task-1");
  assert.deepEqual(codes(failed.report), ["session-not-removed"]);
  assert.match(failed.report.problems[0].message, /Run session stop ada\/task-1 --harness codex/);
  Object.assign(ports.coordination, { removeStopped });
  assert.equal((await run(stop, "ada/task-1")).report.sessions[0].removed, true);
  assert.deepEqual(addresses(), ["ada", "game/art"]);
});

test("a project and a harness select or fill its roles and no task", async (t) => {
  const { addresses, frontend, ports, root, run, task } = await world(t);
  await task("game/art");
  const { report } = await run(stop, "game", "--harness", "codex");
  assert.deepEqual(
    report.sessions.map(({ address }: any) => address),
    ["game/art"],
  );
  assert.ok(frontend("game-art-task-1").running);
  // Every role gets a session of another harness, but the task does not.
  const led: any = await runStart(ports, {
    addresses: [],
    harness: "claude",
    lead: true,
    names: [],
    root,
    trust: [],
  });
  assert.equal(led.ok, true);
  assert.deepEqual(
    led.leads.map(({ address }: any) => address),
    ["ada", "game/art", "game/tech"],
  );
  assert.equal(addresses().filter((address) => address === "game/art/task-1").length, 1);
  await assert.rejects(
    run(start, "game/art/task-1", "--harness", "claude"),
    /The selected roles have no session/,
  );
});

test("a task that was not sent is a problem that says what to do", async (t) => {
  const { addresses, ports, state, task } = await world(t);
  state.tasked = () => {
    throw new Error("the store is busy");
  };
  const unsent = await task("ada");
  assert.deepEqual([unsent.ok, codes(unsent)], [false, ["task-not-sent"]]);
  assert.match(
    unsent.problems[0].message,
    /the store is busy\. Run session stop ada\/task-1 --harness codex and session remove ada\/task-1/,
  );
  assert.equal(unsent.sessions[0].task, undefined);

  ports.codexTrust = async () => false;
  ports.ask = undefined;
  const refused = await task("ada");
  assert.deepEqual(codes(refused), ["directory-not-trusted", "task-not-sent"]);
  assert.match(
    refused.problems[0].message,
    / session start ada --harness codex --task TEXT --trust /,
  );
  assert.deepEqual(addresses(), ["ada", "game/art", "ada/task-1"]);
});

test("a blocked session has its task when a later start brings it up", async (t) => {
  const { bodies, onLaunch, run, task } = await world(t, "claude");
  let broken = true;
  onLaunch((frontend) => broken && frontend.exit());
  const blocked = await task("ada");
  assert.equal(blocked.sessions[0].state, "blocked");
  assert.equal(bodies.length, 1);
  broken = false;
  assert.equal((await run(start, "ada/task-1", "--harness", "claude")).code, 0);
  assert.equal(bodies.length, 1);
});

test("the close of a task schedules the stop of its session alone", async (t) => {
  const { bodies, ports, root, task, tmuxCalls } = await world(t);
  await task("ada");
  await task("ada");
  const scheduled = () => stops(tmuxCalls);
  assert.deepEqual(endTasks(ports, root, [id(1)]), []);
  assert.equal(scheduled().length, 0);
  assert.deepEqual(endTasks(ports, root, [bodies[1]!.id]), []);
  assert.equal(scheduled().length, 1);
  assert.match(scheduled()[0]!.at(-1)!, / session stop ada\/task-2 --harness codex >/);
  assert.match(scheduled()[0]!.at(-1)!, /-u CLAUDE_CODE_SESSION_ID/);
});

test("the conversation of an ended task ends no session of a role", async (t) => {
  const { bodies, ck, files, ports, root, run, state, task, tmuxCalls } = await world(t);
  await task("ada");
  const [member] = state.roles.at(-1)!.sessions;
  // As after a removal by hand, which leaves the file until the next start.
  state.roles.pop();
  state.roles[0]!.sessions = [member!];
  assert.equal(files().length, 1);
  assert.deepEqual(endTasks(ports, root, [bodies[0]!.id]), []);
  assert.equal(stops(tmuxCalls).length, 0);
  assert.equal(callsOf(ck, "removeStopped").length, 0);
  // The next start deletes it.
  assert.equal((await run(start, "ada")).code, 0);
  assert.deepEqual(files(), []);
});
