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
  const registry = () => readRegistry(storeFixture().layout);

  it("binds the role whose effective harness conversation equals the harness variable", () => {
    const roles = registry();
    expect(identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: TECH })).toEqual({
      nativeId: TECH,
      role: "archies-dog-walks/tech",
    });
    expect(identifyCaller(roles, { CODEX_THREAD_ID: ART })).toEqual({
      nativeId: ART,
      role: "archies-dog-walks/art",
    });
    // A variable naming no binding is ignored when the other variable binds a role.
    expect(
      identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: COORDINATOR, CODEX_THREAD_ID: TECH_CODEX }),
    ).toEqual({ nativeId: COORDINATOR, role: "game-coordinator" });
    // Both variables binding a role is ambiguous.
    expect(() =>
      identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: COORDINATOR, CODEX_THREAD_ID: ART }),
    ).toThrow("caller-ambiguous");
  });

  it("is the operator without a session and refuses an unbound session", () => {
    const roles = registry();
    expect(identifyCaller(roles, {})).toEqual(OPERATOR_ACTOR);
    expect(identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: "" })).toEqual(OPERATOR_ACTOR);
    expect(isOperator(identifyCaller(roles, {}))).toBe(true);
    // Tech's effective harness is Claude, so its Codex ID does not bind it; Art is on Codex.
    expect(() => identifyCaller(roles, { CODEX_THREAD_ID: TECH_CODEX })).toThrow("caller-unbound");
    expect(() => identifyCaller(roles, { CLAUDE_CODE_SESSION_ID: ART })).toThrow("caller-unbound");
    expect(() => identifySession(roles, {})).toThrow("session-required");
    expect(identifySession(roles, { CLAUDE_CODE_SESSION_ID: TECH }).role).toBe(
      "archies-dog-walks/tech",
    );
  });

  it("refuses an ID bound to more than one role", () => {
    const { layout } = storeFixture((roles) => {
      roles["archies-dog-walks/gameplay"] = {
        ...roles["archies-dog-walks/gameplay"],
        conversations: { claude: TECH },
      };
    });
    expect(() => identifyCaller(readRegistry(layout), { CLAUDE_CODE_SESSION_ID: TECH })).toThrow(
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

  it("acts as its parent's role only when the parent is bound on Codex", () => {
    const roles = readRegistry(storeFixture().layout);
    expect(identifyCaller(roles, { CODEX_HOME: codexHome(ART), CODEX_THREAD_ID: CHILD })).toEqual({
      nativeId: ART,
      role: "archies-dog-walks/art",
    });
    // Tech's Codex conversation is not its effective binding, so its child stays unbound.
    expect(() =>
      identifyCaller(roles, { CODEX_HOME: codexHome(TECH_CODEX), CODEX_THREAD_ID: CHILD }),
    ).toThrow("caller-unbound");
  });
});

describe("sessionOf", () => {
  it("names the one set harness variable, or none", () => {
    expect(sessionOf({})).toBeNull();
    expect(sessionOf({ CODEX_THREAD_ID: ART })).toEqual({ harness: "codex", nativeId: ART });
    expect(() => sessionOf({ CLAUDE_CODE_SESSION_ID: TECH, CODEX_THREAD_ID: ART })).toThrow(
      "caller-ambiguous",
    );
  });
});
