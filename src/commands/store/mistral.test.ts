import { existsSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { wakeFilePath } from "../../adapters/claude/wakeFile.ts";
import { main } from "../../cli.ts";
import { TEST_CLOCK, TEST_CONTEXT, TEST_HOST } from "../../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { openQuestion, recordQuestionAnswer } from "../../store/decisions/questions.ts";
import { readInbox, sendMessage } from "../../store/messages/messages.ts";
import { wakeRecipient, wakeState } from "../../store/messages/wake.ts";
import { COORDINATOR, GAME, storeFixture, TECH, TECH_CODEX } from "../../store/testStore.ts";

const ROLE = `${GAME}/tech`;
const VIBE = "00000000-0000-4000-8000-0000000000e1";
const ACTOR = { role: ROLE, nativeId: VIBE };

function setup() {
  const fixture = storeFixture();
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
  const bind = () =>
    updateRegistry(TEST_CLOCK, fixture.layout, readRegistry(fixture.layout).revision, (draft) => {
      draft.roles[ROLE]!.harness = "mistral";
      draft.roles[ROLE]!.conversations.mistral = VIBE;
    });
  return { ...fixture, bind, read, run };
}

describe("Mistral harness core", () => {
  it("lists a registered Mistral ID but cannot verify it or attribute an unidentified Vibe caller", async () => {
    const { bind, layout, read, run } = setup();
    bind();
    const before = readRegistry(layout);
    expect((await run(["role", "list", ROLE])).json.roles[0]).toMatchObject({
      harness: "mistral",
      conversations: { mistral: VIBE, claude: TECH, codex: TECH_CODEX },
    });
    expect((await run(["role", "check", ROLE])).json).toMatchObject({
      ok: false,
      roles: [{ harness: "mistral", conversation: VIBE, bound: true, exists: null, socket: null }],
      problems: [{ code: "conversation-unknown" }],
    });
    expect((await run(["role", "join", ROLE], { VIBE_SESSION: "1" })).err).toContain(
      "caller-unbound",
    );
    expect((await run(["msg", "inbox"], { VIBE_SESSION: "1" })).err).toContain("caller-unbound");
    expect(
      (await run(["msg", "inbox"], { VIBE_SESSION: "1", CODEX_THREAD_ID: TECH_CODEX })).err,
    ).toContain("caller-ambiguous");
    expect(readRegistry(layout)).toEqual(before);
    expect(read((store) => store.events())).toEqual([]);
  });

  it("keeps Mistral inbox originals durable and manual guards out of the failure streak", async () => {
    const { bind, layout } = setup();
    bind();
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
          { role: "game-coordinator", nativeId: COORDINATOR },
          { id, body: "Manual inbox", to: ROLE },
        );
        // eslint-disable-next-line no-await-in-loop
        const result = await wakeRecipient({ store, layout, env: {}, ports: { connect } }, ROLE);
        expect(result).toMatchObject({ status: "guarded", reason: "manual-inbox-required" });
      }
      expect(connect).not.toHaveBeenCalled();
      expect(existsSync(wakeFilePath(layout, ROLE))).toBe(false);
      expect(store.index.get("wake_failures", [ROLE])).toBeUndefined();
      expect(wakeState(store, ROLE)).toEqual({ pending: true, outstanding: null });
      expect(readInbox(store, ACTOR, {}).messages).toHaveLength(3);
      expect(wakeState(store, ROLE).pending).toBe(false);
    } finally {
      store.close();
    }
  });

  it("retains the user-answer fence for a Mistral question", () => {
    const { read } = setup();
    read((store) => {
      openQuestion(store, ACTOR, { id: "q-mistral", title: "Proceed?", harness: "mistral" });
      expect(() =>
        recordQuestionAnswer(TEST_HOST, store, ACTOR, "q-mistral", { by: ROLE, text: "Yes" }),
      ).toThrow("invalid-by");
      expect(
        recordQuestionAnswer(TEST_HOST, store, ACTOR, "q-mistral", { by: "user", text: "Yes" })
          .question,
      ).toMatchObject({ state: "answered", role: ROLE });
    });
  });
});
