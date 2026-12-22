import { existsSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { wakeFilePath } from "../../adapters/claude/wakeFile.ts";
import { main } from "../../cli.ts";
import { TEST_CONTEXT, TEST_HOST } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { openQuestion, recordQuestionAnswer } from "../../store/decisions/questions.ts";
import { sendMessage } from "../../store/messages/messages.ts";
import { takeAll } from "../../store/messages/testInbox.ts";
import { wakeRecipient, wakeState } from "../../store/messages/wake.ts";
import { COORDINATOR, GAME, storeFixture, TECH_CODEX } from "../../store/testStore.ts";

const CREW = `${GAME}/tech`;
const VIBE = "00000000-0000-4000-8000-0000000000e1";
const ACTOR = { crew: CREW, conversation: VIBE };

/** The tech crew's only session is on Mistral. */
function setup() {
  const fixture = storeFixture((sessions) => {
    const others = sessions.filter(({ crew }) => crew !== CREW);
    sessions.splice(0, sessions.length, ...others, {
      conversation: VIBE,
      crew: CREW,
      harness: "mistral",
    });
  });
  const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
    let out = "";
    let err = "";
    const code = await main(
      {
        cwd: fixture.root,
        env: { HOME: fixture.base, PATH: process.env.PATH, ...env },
        out: (line) => (out += line),
        err: (line) => (err += line),
      },
      ["--root", fixture.root, ...args],
    );
    return { code, err, json: out ? JSON.parse(out) : null };
  };
  const read = <T>(fn: (store: Store) => T): T => {
    const store = Store.forLayout(TEST_CONTEXT, fixture.layout);
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };
  return { ...fixture, read, run };
}

describe("Mistral harness core", () => {
  it("lists a registered Mistral ID but cannot verify it or attribute an unidentified Vibe caller", async () => {
    const { layout, read, run } = setup();
    const before = readRegistry(layout);
    const { crews } = (await run(["crew", "list"])).json;
    expect(crews.find(({ address }: { address: string }) => address === CREW)).toMatchObject({
      sessions: [{ conversation: VIBE, harness: "mistral", mistralSession: null }],
    });
    expect((await run(["crew", "check", CREW])).json).toMatchObject({
      // No start hook has run for it yet.
      sessions: [{ conversation: VIBE, exists: false, harness: "mistral", running: false }],
    });
    expect((await run(["crew", "join", CREW], { VIBE_SESSION: "1" })).err).toContain(
      "caller-unbound",
    );
    expect((await run(["msg", "inbox"], { VIBE_SESSION: "1" })).err).toContain("caller-unbound");
    expect(
      (await run(["msg", "inbox"], { VIBE_SESSION: "1", CODEX_THREAD_ID: TECH_CODEX })).err,
    ).toContain("caller-ambiguous");
    expect(readRegistry(layout)).toEqual(before);
    expect(read((store) => store.events())).toEqual([]);
  });

  it("keeps inbox messages durable and a crew without a running session out of the failure streak", async () => {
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
          { crew: "game-coordinator", conversation: COORDINATOR },
          { id, body: "Manual inbox", to: CREW },
        );
        // eslint-disable-next-line no-await-in-loop
        const result = await wakeRecipient({ store, layout, env: {}, ports: { connect } }, CREW);
        expect(result).toMatchObject({ reason: "session-not-running", status: "refused" });
      }
      expect(connect).not.toHaveBeenCalled();
      expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(false);
      expect(store.index.get("wake_failures", [CREW])).toBeUndefined();
      expect(wakeState(store, CREW)).toEqual({ pending: true, outstanding: null });
      expect(takeAll(store, ACTOR).messages).toHaveLength(3);
      expect(wakeState(store, CREW).pending).toBe(false);
    } finally {
      store.close();
    }
  });

  it("retains the user-answer fence for a Mistral question", () => {
    const { read } = setup();
    read((store) => {
      openQuestion(store, ACTOR, { id: "q-mistral", title: "Proceed?", harness: "mistral" });
      expect(() =>
        recordQuestionAnswer(TEST_HOST, store, ACTOR, "q-mistral", { by: CREW, text: "Yes" }),
      ).toThrow("invalid-by");
      expect(
        recordQuestionAnswer(TEST_HOST, store, ACTOR, "q-mistral", { by: "user", text: "Yes" })
          .question,
      ).toMatchObject({ crew: CREW, state: "answered" });
    });
  });
});
