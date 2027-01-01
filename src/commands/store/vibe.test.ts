import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { writeConnection } from "../../adapters/shared/connection.ts";
import { processFrontend } from "../../adapters/shared/process.ts";
import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { takeAll } from "../../store/messages/testMessages.ts";
import { wakeRecipient } from "../../store/messages/wake.ts";
import { storeFollowClears } from "../../store/sessions/rebind.ts";
import { COORDINATOR, GAME, storeFixture } from "../../store/testStore.ts";
import { cliAt } from "../../testCli.ts";

const ADDRESS = `${GAME}/tech`;
const VIBE = "00000000-0000-4000-8000-0000000000e1";
const ACTOR = { address: ADDRESS, conversation: VIBE };

/** The tech role's only session is on Vibe. */
function setup() {
  const fixture = storeFixture((sessions) => {
    const others = sessions.filter(({ address }) => address !== ADDRESS);
    sessions.splice(0, sessions.length, ...others, {
      conversation: VIBE,
      address: ADDRESS,
      harness: "vibe",
    });
  });
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    cliAt(fixture.root, fixture.root, { HOME: fixture.base, PATH: process.env.PATH, ...env })(
      ...args,
    );
  return { ...fixture, run };
}

describe("Vibe harness core", () => {
  it("acts as its session by the ID that the kit gave it, and refuses a Vibe that the user opened", async () => {
    const { layout, run } = setup();
    const env = { COORDINATION_KIT_VIBE_SESSION_ID: VIBE, VIBE_SESSION: "1" };
    expect((await run(["msg", "list"], env)).json).toMatchObject({ address: ADDRESS });
    expect((await run(["session", "join"], env)).json).toMatchObject({
      address: ADDRESS,
      joined: false,
      session: { conversation: VIBE, harness: "vibe" },
    });
    const before = readRegistry(layout);
    for (const args of [
      ["session", "join", ADDRESS],
      ["msg", "list"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { err } = await run(args, { VIBE_SESSION: "1" });
      expect(err).toContain('"error":"caller-unbound"');
      expect(err).toContain("run session start ADDRESS --harness vibe");
    }
    expect(readRegistry(layout)).toEqual(before);
  });

  it("moves only for a launch to the conversation that the last /clear in it started", () => {
    const { base, layout } = setup();
    const [next, last] = [1, 2].map((n) => `00000000-0000-4000-8000-0000000001e${n}`);
    const env = { HOME: base };
    const clear = (from: string, into: string) => {
      const directory = join(base, ".vibe", "logs", "session", "unified", from);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "meta.json"), JSON.stringify({ cleared_into: into }));
    };
    const context = { ...TEST_CONTEXT, env, layout };
    const vibe = () => readRegistry(layout).sessions.find(({ harness }) => harness === "vibe")!;
    const { name } = vibe();
    expect(storeFollowClears(context, [name])).toBe(false);
    clear(VIBE, next!);
    clear(next!, last!);
    expect(storeFollowClears(context, [])).toBe(false);
    expect(vibe().conversation).toBe(VIBE);
    expect(storeFollowClears(context, [name])).toBe(true);
    expect(vibe()).toMatchObject({ clearedFrom: [VIBE, next], conversation: last, name });
    expect(storeFollowClears(context, [name])).toBe(false);
  });

  it("follows more /clear than the registry keeps, to the last one", () => {
    const { base, layout } = setup();
    const chain = Array.from({ length: 21 }, (_, n) =>
      n === 0 ? VIBE : `00000000-0000-4000-8000-0000000002${String(n).padStart(2, "0")}`,
    );
    for (const [n, into] of chain.slice(1).entries()) {
      const directory = join(base, ".vibe", "logs", "session", "unified", chain[n]!);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "meta.json"), JSON.stringify({ cleared_into: into }));
    }
    const vibe = () => readRegistry(layout).sessions.find(({ harness }) => harness === "vibe")!;
    const context = { ...TEST_CONTEXT, env: { HOME: base }, layout };
    expect(storeFollowClears(context, [vibe().name])).toBe(true);
    expect(vibe()).toMatchObject({ clearedFrom: chain.slice(4, 20), conversation: chain[20] });
  });

  it("keeps messages durable and a role without a running session out of the failure streak", async () => {
    const { layout } = setup();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const connect = vi.fn();
    try {
      for (const id of [
        "00000000-0000-4000-8000-000000000011",
        "00000000-0000-4000-8000-000000000012",
        "00000000-0000-4000-8000-000000000013",
      ]) {
        sendMessage(
          store,
          { address: "game-coordinator", conversation: COORDINATOR },
          { id, body: "Read by hand", to: ADDRESS },
        );
        // eslint-disable-next-line no-await-in-loop
        const result = await wakeRecipient({ store, layout, env: {}, ports: { connect } }, ADDRESS);
        expect(result).toMatchObject({ reason: "session-not-running", status: "refused" });
      }
      expect(connect).not.toHaveBeenCalled();
      expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(false);
      expect(store.index.get("wake_failures", [ADDRESS])).toBeUndefined();
      expect(store.index.get("wake_state", [ADDRESS, "archie-tech"])).toBeUndefined();
      expect(takeAll(store, ACTOR).messages).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it("is woken through its connection, and reads by hand without one", async () => {
    const { base, layout } = setup();
    const bin = join(base, "vibe-rs");
    symlinkSync("/bin/sh", bin);
    const args = ["-c", "echo ready; read _", "vibe", "--session-id", VIBE];
    const window = spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"] });
    await once(window.stdout, "data");
    const store = Store.forLayout(TEST_CONTEXT, layout);
    onTestFinished(() => {
      window.kill("SIGKILL");
      store.close();
    });
    const send = async (id: string) => {
      sendMessage(
        store,
        { address: "game-coordinator", conversation: COORDINATOR },
        { body: "Now", id, to: ADDRESS },
      );
      return wakeRecipient({ env: {}, layout, store }, ADDRESS);
    };
    expect(await send("00000000-0000-4000-8000-000000000021")).toMatchObject({
      reason: "manual-list-required",
      status: "refused",
    });
    const client = processFrontend(process.pid)!;
    const session = "archie-tech";
    writeConnection(layout, {
      address: ADDRESS,
      client,
      conversation: VIBE,
      id: "one",
      schema: 1,
      session,
    });
    expect(await send("00000000-0000-4000-8000-000000000022")).toMatchObject({
      status: "accepted",
    });
    expect(existsSync(wakeFilePath(layout, session))).toBe(true);
  });
});
