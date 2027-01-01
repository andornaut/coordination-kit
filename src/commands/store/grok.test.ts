import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { writeConnection } from "../../adapters/shared/connection.ts";
import { processFrontend, processIdentity } from "../../adapters/shared/process.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { wakeRecipient } from "../../store/messages/wake.ts";
import { sessionStates } from "../../store/sessions/running.ts";
import { COORDINATOR, GAME, storeFixture } from "../../store/testStore.ts";
import { cliAt } from "../../testCli.ts";

const ADDRESS = `${GAME}/tech`;
const [GROK, NEXT, LAST, SUBAGENT] = [1, 2, 3, 4].map(
  (n) => `00000000-0000-4000-8000-0000000000f${n}`,
) as [string, string, string, string];

/** The tech role's only session is on Grok, whose window runs and was launched with its conversation. */
async function setup() {
  const fixture = storeFixture((sessions) => {
    const others = sessions.filter(({ address }) => address !== ADDRESS);
    sessions.splice(0, sessions.length, ...others, {
      address: ADDRESS,
      conversation: GROK,
      harness: "grok",
    });
  });
  const { base, layout, root } = fixture;
  const program = join(base, "grok");
  symlinkSync("/bin/sh", program);
  const args = ["-c", "echo ready; read _", "grok", "--session-id", GROK];
  const window = spawn(program, args, { stdio: ["pipe", "pipe", "inherit"] });
  onTestFinished(() => void window.kill("SIGKILL"));
  await once(window.stdout, "data");
  mkdirSync(join(base, ".grok"));
  const env = { HOME: base };
  const run = (command: string[], own: NodeJS.ProcessEnv) =>
    cliAt(root, root, { ...env, PATH: process.env.PATH, ...own })(...command);
  return {
    ...fixture,
    env,
    /** Run COMMAND in the shell of CONVERSATION in the window. */
    inGrok: (command: string[], conversation: string) =>
      run(command, { COORDINATION_KIT_GROK_SESSION_ID: GROK, GROK_SESSION_ID: conversation }),
    /** Let the window have the conversations IDS open. */
    open: (...ids: string[]) => {
      const { pid, startTime } = processIdentity(window.pid!)!;
      const rows = ids.map((id) => ({ pid, pid_start: Number(startTime), session_id: id }));
      writeFileSync(join(base, ".grok", "active_sessions.json"), JSON.stringify(rows));
    },
    run,
    session: () => readRegistry(layout).sessions.find(({ harness }) => harness === "grok")!,
    window,
  };
}

it("moves to the conversation of /new or /fork at its first command, and never back", async () => {
  const { inGrok, open, session } = await setup();
  open(GROK);
  expect((await inGrok(["msg", "list"], GROK)).json).toMatchObject({ address: ADDRESS });
  // A subagent acts as its session.
  expect((await inGrok(["msg", "list"], SUBAGENT)).json).toMatchObject({ address: ADDRESS });
  expect(session().conversation).toBe(GROK);
  open(GROK, NEXT);
  expect((await inGrok(["session", "join"], NEXT)).json).toMatchObject({
    address: ADDRESS,
    cleared: { from: GROK },
    joined: false,
    session: { conversation: NEXT },
  });
  // After a /fork the window has only the new one open.
  open(LAST);
  expect((await inGrok(["msg", "list"], LAST)).json).toMatchObject({ address: ADDRESS });
  expect(session()).toMatchObject({ clearedFrom: [GROK, NEXT], conversation: LAST });
  open(GROK, LAST);
  for (const conversation of [GROK, SUBAGENT]) {
    // eslint-disable-next-line no-await-in-loop
    expect((await inGrok(["msg", "list"], conversation)).json).toMatchObject({ address: ADDRESS });
  }
  expect(session().conversation).toBe(LAST);
});

it("lets a Grok that the user opened join, and refuses it before", async () => {
  const { run, session, window } = await setup();
  const own = { GROK_SESSION_ID: NEXT };
  expect((await run(["msg", "list"], own)).err).toContain('"error":"caller-unbound"');
  window.stdin.end();
  await once(window, "exit");
  expect((await run(["session", "join", ADDRESS], own)).json).toMatchObject({
    joined: true,
    replaced: { from: GROK },
    session: { conversation: NEXT, harness: "grok" },
  });
  expect(session().conversation).toBe(NEXT);
});

it("is woken through its connection, and reads by hand without one", async () => {
  const { env, layout, session, window } = await setup();
  const store = Store.forLayout(TEST_CONTEXT, layout);
  onTestFinished(() => store.close());
  const state = async () => (await sessionStates({ env, layout }, [session()])).get(session().name);
  const send = async (id: string) => {
    const sender = { address: "game-coordinator", conversation: COORDINATOR };
    sendMessage(store, sender, { body: "Now", id, to: ADDRESS });
    return wakeRecipient({ env, layout, store }, ADDRESS);
  };
  expect(await state()).toBe("assumed");
  expect(await send("00000000-0000-4000-8000-000000000021")).toMatchObject({
    reason: "manual-list-required",
    status: "refused",
  });
  const client = processFrontend(process.pid)!;
  const { name } = session();
  writeConnection(layout, {
    ...{ address: ADDRESS, client, conversation: GROK, id: "one" },
    ...{ schema: 1, session: name },
  });
  expect(await state()).toBe(true);
  expect(await send("00000000-0000-4000-8000-000000000022")).toMatchObject({ status: "accepted" });
  // The companion ends with the window.
  writeConnection(layout, {
    ...{ address: ADDRESS, client: { ...client, startTime: "1" }, conversation: GROK, id: "one" },
    ...{ schema: 1, session: name },
  });
  expect(await state()).toBe("assumed");
  window.stdin.end();
  await once(window, "exit");
  expect(await state()).toBe(false);
});
