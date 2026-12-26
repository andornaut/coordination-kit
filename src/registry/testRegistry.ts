// Test scaffolding: write a registry of sessions. Synthetic IDs only. Used only by tests.
import type { Layout } from "../core/configuration/layout.ts";
import {
  CLAUDE_COORDINATOR,
  CLAUDE_TECH,
  CODEX_TECH,
  TEST_CLOCK,
  TEST_NOW,
} from "../core/testFixtures.ts";
import type { Harness, Registry, SessionRecord } from "./schema.ts";
import { nextSessionName } from "./sessions.ts";
import { readRegistry, updateRegistry } from "./store.ts";

export interface SessionInput {
  address: string;
  conversation: string;
  harness?: Harness;
  name?: string;
  clearedFrom?: readonly string[];
  codexResetFrom?: readonly string[];
}

/** The fixture coordinator's sessions: tech on Claude and on Codex, and the coordinator. */
export function fixtureSessions(): SessionInput[] {
  return [
    { address: "archies-dog-walks/tech", conversation: CLAUDE_TECH },
    { address: "archies-dog-walks/tech", conversation: CODEX_TECH, harness: "codex" },
    { address: "game-coordinator", conversation: CLAUDE_COORDINATOR },
  ];
}

/**
 * Session records for `inputs`, appended to `existing` in order and named as `session join` would.
 */
export function sessionRecords(
  config: Layout["config"],
  inputs: readonly SessionInput[],
  existing: readonly SessionRecord[] = [],
): SessionRecord[] {
  const sessions = [...existing];
  for (const input of inputs) {
    const registry = { revision: 0, schema: 3, sessions, updatedAt: TEST_NOW } as Registry;
    sessions.push({
      address: input.address,
      conversation: input.conversation,
      harness: input.harness ?? "claude",
      joinedAt: TEST_NOW,
      name:
        input.name ?? nextSessionName(registry, config, input.address, input.harness ?? "claude"),
      ...(input.clearedFrom === undefined ? {} : { clearedFrom: input.clearedFrom }),
      ...(input.codexResetFrom === undefined ? {} : { codexResetFrom: input.codexResetFrom }),
    });
  }
  return sessions;
}

/** Append `sessions` to the registry in order, naming each as `session join` would. */
export function registerSessions(layout: Layout, sessions: readonly SessionInput[]): Registry {
  const current = readRegistry(layout);
  return updateRegistry(TEST_CLOCK, layout, current.revision, (draft) => {
    draft.sessions = sessionRecords(layout.config, sessions, current.sessions);
  });
}
