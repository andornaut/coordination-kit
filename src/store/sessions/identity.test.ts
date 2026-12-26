import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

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
    expect(identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: TECH }, layout)).toEqual({
      conversation: TECH,
      address: "archies-dog-walks/tech",
      session: "archie-tech",
    });
    expect(identifyCaller(roles, { CODEX_THREAD_ID: ART }, layout)).toEqual({
      conversation: ART,
      address: "archies-dog-walks/art",
      session: "archie-art",
    });
    // Both variables set is ambiguous, whether or not each names a session.
    for (const codex of [TECH_CODEX, ART]) {
      expect(() =>
        identifyCaller(
          roles,
          { CLAUDE_CODE_SESSION_ID: COORDINATOR, CODEX_THREAD_ID: codex },
          layout,
        ),
      ).toThrow("caller-ambiguous");
    }
  });

  it("is the operator without a session and refuses an unbound session", () => {
    const { layout } = storeFixture();
    const roles = readRegistry(layout);
    expect(identifyCaller(roles, {}, layout)).toEqual(OPERATOR_ACTOR);
    expect(identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: "" }, layout)).toEqual(OPERATOR_ACTOR);
    expect(isOperator(identifyCaller(roles, {}, layout))).toBe(true);
    // A conversation names a session only on its own harness: Art's is a Codex thread.
    expect(() => identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: ART }, layout)).toThrow(
      "caller-unbound",
    );
    expect(() => identifySession(roles, {}, layout)).toThrow("session-required");
    expect(identifySession(roles, { CLAUDE_CODE_SESSION_ID: TECH }, layout).address).toBe(
      "archies-dog-walks/tech",
    );
  });
});

describe("sessionOf for Pi", () => {
  const PI = "01900000-0000-7000-8000-0000000000c1";

  it("reads PI_SESSION_ID for pi and PI_ROAM_SESSION_ID for pi-roam, and refuses both", () => {
    expect(sessionOf({ PI_SESSION_ID: PI })).toEqual({ conversation: PI, harness: "pi" });
    expect(sessionOf({ PI_ROAM_SESSION_ID: PI })).toEqual({ conversation: PI, harness: "pi-roam" });
    expect(() => sessionOf({ PI_ROAM_SESSION_ID: PI, PI_SESSION_ID: PI })).toThrow(
      "caller-ambiguous",
    );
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
    expect(
      identifyCaller(roles, { CODEX_HOME: codexHome(ART), CODEX_THREAD_ID: CHILD }, layout),
    ).toEqual({
      conversation: ART,
      address: "archies-dog-walks/art",
      session: "archie-art",
    });
    // No Codex session has the coordinator's Claude conversation.
    expect(() =>
      identifyCaller(roles, { CODEX_HOME: codexHome(COORDINATOR), CODEX_THREAD_ID: CHILD }, layout),
    ).toThrow("caller-unbound");
  });
});
