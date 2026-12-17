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

describe("sessionOf", () => {
  it("names the one set harness variable, or none", () => {
    expect(sessionOf({})).toBeNull();
    expect(sessionOf({ CODEX_THREAD_ID: ART })).toEqual({ harness: "codex", nativeId: ART });
    expect(() => sessionOf({ CLAUDE_CODE_SESSION_ID: TECH, CODEX_THREAD_ID: ART })).toThrow(
      "caller-ambiguous",
    );
  });
});
