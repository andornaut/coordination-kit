import { existsSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { takeAll } from "../../store/messages/testInbox.ts";
import { wakeRecipient } from "../../store/messages/wake.ts";
import { COORDINATOR, GAME, storeFixture, TECH_CODEX, withStore } from "../../store/testStore.ts";
import { cliAt } from "../../testCli.ts";
import { sessionCheck } from "../sessionCheck.ts";
import type { RoleEntry } from "../sessionList.ts";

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
  const read = <T>(fn: (store: Store) => T): T => withStore(fixture.layout, fn);
  return { ...fixture, read, run };
}

describe("Vibe harness core", () => {
  it("lists a registered Vibe ID but cannot verify it or attribute an unidentified Vibe caller", async () => {
    const { layout, read, run } = setup();
    const before = readRegistry(layout);
    const { roles } = (await run(["session", "list"])).json as { roles: RoleEntry[] };
    expect(roles.find(({ address }: { address: string }) => address === ADDRESS)).toMatchObject({
      sessions: [{ conversation: VIBE, harness: "vibe", frontend: null }],
    });
    expect(await sessionCheck({}, layout, before, [ADDRESS])).toMatchObject({
      // No start hook has run for it yet.
      sessions: [{ conversation: VIBE, exists: false, harness: "vibe", running: false }],
    });
    expect((await run(["session", "join", ADDRESS], { VIBE_SESSION: "1" })).err).toContain(
      "caller-unbound",
    );
    expect((await run(["msg", "inbox"], { VIBE_SESSION: "1" })).err).toContain("caller-unbound");
    expect(
      (await run(["msg", "inbox"], { VIBE_SESSION: "1", CODEX_THREAD_ID: TECH_CODEX })).err,
    ).toContain("caller-ambiguous");
    expect(readRegistry(layout)).toEqual(before);
    expect(read((store) => store.events())).toEqual([]);
  });

  it("keeps inbox messages durable and a role without a running session out of the failure streak", async () => {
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
          { id, body: "Manual inbox", to: ADDRESS },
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
});
