import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { withoutCaller } from "../../adapters/shared/caller.ts";
import { readRegistry } from "../../registry/store.ts";
import { ART, COORDINATOR, storeFixture, TECH, TECH_CODEX } from "../testStore.ts";
import {
  identifyCaller,
  identifySession,
  isOperator,
  OPERATOR_ACTOR,
  sessionOf,
} from "./identity.ts";

describe("identifyCaller", () => {
  it("is the session whose harness and conversation are the calling session's", () => {
    const { layout } = storeFixture();
    const roles = readRegistry(layout);
    expect(identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: TECH })).toEqual({
      conversation: TECH,
      address: "archies-dog-walks/tech",
      session: "archie-tech",
    });
    expect(identifyCaller(roles, { CODEX_THREAD_ID: ART })).toEqual({
      conversation: ART,
      address: "archies-dog-walks/art",
      session: "archie-art",
    });
    // Both variables set is ambiguous, whether or not each names a session.
    for (const codex of [TECH_CODEX, ART]) {
      expect(() =>
        identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: COORDINATOR, CODEX_THREAD_ID: codex }),
      ).toThrow("caller-ambiguous");
    }
  });

  it("is the operator without a session and refuses an unbound session", () => {
    const { layout } = storeFixture();
    const roles = readRegistry(layout);
    expect(identifyCaller(roles, {})).toEqual(OPERATOR_ACTOR);
    expect(identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: "" })).toEqual(OPERATOR_ACTOR);
    expect(isOperator(identifyCaller(roles, {}))).toBe(true);
    // A conversation names a session only on its own harness: Art's is a Codex thread.
    expect(() => identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: ART })).toThrow("caller-unbound");
    expect(() => identifySession(roles, {})).toThrow("session-required");
    expect(identifySession(roles, { CLAUDE_CODE_SESSION_ID: TECH }).address).toBe(
      "archies-dog-walks/tech",
    );
  });
});

describe("sessionOf for Pi", () => {
  const PI = "01900000-0000-7000-8000-0000000000c1";

  it("counts the session that the kit's extension names before Pi's own variable", () => {
    // In a subagent, PI_SESSION_ID is that of the subagent.
    const child = { PI_SESSION_ID: "child" };
    expect(sessionOf({ ...child, COORDINATION_KIT_PI_SESSION_ID: PI })).toEqual({
      conversation: PI,
      harness: "pi",
    });
    expect(withoutCaller({ ...child, COORDINATION_KIT_PI_SESSION_ID: PI, HOME: "/" })).toEqual({
      HOME: "/",
    });
  });

  it("reads PI_SESSION_ID for pi and PI_ROAM_SESSION_ID for pi-roam, and refuses both", () => {
    expect(sessionOf({ PI_SESSION_ID: PI })).toEqual({ conversation: PI, harness: "pi" });
    expect(sessionOf({ PI_ROAM_SESSION_ID: PI })).toEqual({ conversation: PI, harness: "pi-roam" });
    expect(() => sessionOf({ PI_ROAM_SESSION_ID: PI, PI_SESSION_ID: PI })).toThrow(
      "caller-ambiguous",
    );
  });
});

describe("sessionOf in Vibe's shell", () => {
  const VIBE = { COORDINATION_KIT_VIBE_SESSION_ID: "vibe", VIBE_SESSION: "1" };
  const MODEL_OF = {
    COORDINATION_KIT_PI_SESSION_ID: "pi",
    PI_ROAM_SESSION_ID: "roam",
    VIBE_SESSION: "1",
  };

  it.each([
    ["the Vibe that the kit started", { ...MODEL_OF, ...VIBE }, "vibe"],
    [
      "the Vibe that the kit started, without Vibe's own variable",
      { ...MODEL_OF, ...VIBE, VIBE_SESSION: "" },
      "vibe",
    ],
    ["Pi Roam, whose model Vibe runs", MODEL_OF, "pi-roam"],
    ["Pi, whose model Vibe runs", { ...MODEL_OF, PI_ROAM_SESSION_ID: "" }, "pi"],
    [
      "Claude, which Vibe's shell runs",
      { ...MODEL_OF, ...VIBE, CLAUDE_CODE_SESSION_ID: "claude" },
      "claude",
    ],
    ["Codex, which Vibe's shell runs", { ...MODEL_OF, ...VIBE, CODEX_THREAD_ID: "codex" }, "codex"],
  ])("is %s", (_case, env, harness) => {
    expect(sessionOf(env)).toEqual({ conversation: harness.replace("pi-", ""), harness });
  });

  it("refuses a Vibe without an ID and says what to do, and two harnesses in the shell", () => {
    expect(() => sessionOf({ VIBE_SESSION: "1" })).toThrow(
      expect.objectContaining({
        code: "caller-unbound",
        reason: expect.stringContaining("session start ADDRESS --harness vibe") as string,
      }),
    );
    const both = { ...VIBE, CLAUDE_CODE_SESSION_ID: "claude", CODEX_THREAD_ID: "codex" };
    expect(() => sessionOf(both)).toThrow("caller-ambiguous");
  });
});

describe("identifyCaller for a Codex child thread", () => {
  const CHILD = "01900000-0000-7000-8000-0000000000b1";

  /** A Codex home holding CHILD's rollout, spawned by `parent`. */
  function codexHome(parent: string): string {
    const home = mkdtempSync(join(tmpdir(), "ck-codex-home-"));
    const day = join(home, "sessions", "2024", "06", "10");
    mkdirSync(day, { recursive: true });
    const meta = {
      payload: { id: CHILD, source: { subagent: { thread_spawn: { parent_thread_id: parent } } } },
      type: "session_meta",
    };
    writeFileSync(
      join(day, `rollout-2024-06-10T02-35-18-${CHILD}.jsonl`),
      `${JSON.stringify(meta)}\n`,
    );
    return home;
  }

  it("acts as the session of its parent's Codex conversation", () => {
    const { layout } = storeFixture();
    const roles = readRegistry(layout);
    expect(identifyCaller(roles, { CODEX_HOME: codexHome(ART), CODEX_THREAD_ID: CHILD })).toEqual({
      conversation: ART,
      address: "archies-dog-walks/art",
      session: "archie-art",
    });
    // No Codex session has the coordinator's Claude conversation.
    expect(() =>
      identifyCaller(roles, { CODEX_HOME: codexHome(COORDINATOR), CODEX_THREAD_ID: CHILD }),
    ).toThrow("caller-unbound");
  });
});

describe("sessionOf in Grok's shell", () => {
  const [LAUNCHED, SUBAGENT] = ["launched", "subagent"];

  it("counts the session of the launch, and Grok's own variable in a Grok that the user opened", () => {
    const own = { GROK_SESSION_ID: SUBAGENT };
    expect(sessionOf(own)).toEqual({ conversation: SUBAGENT, harness: "grok" });
    const env = { ...own, COORDINATION_KIT_GROK_SESSION_ID: LAUNCHED };
    expect(sessionOf(env)).toEqual({ conversation: LAUNCHED, harness: "grok" });
    expect(sessionOf({ ...env, VIBE_SESSION: "1" })?.harness).toBe("grok");
    expect(() => sessionOf({ ...env, CODEX_THREAD_ID: "codex" })).toThrow("caller-ambiguous");
    expect(withoutCaller({ ...env, HOME: "/" })).toEqual({ HOME: "/" });
  });
});
