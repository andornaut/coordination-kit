import assert from "node:assert/strict";

import { test } from "vitest";

import type { SessionCheckEntry } from "./coordination.ts";
import {
  launchDecision,
  sameSession,
  selectedRoles,
  selectedSessions,
  sessionEntry,
} from "./sessionList.ts";
import { coordinationKit, type FixtureRole, role } from "./testing/coordinationKit.ts";
import { id } from "./testing/workspace.ts";

const SOCKET = "/run/codex.sock";

/**
 * Three sessions of ada/tech share one directory, and games is the role of the root's own project.
 */
const fixture = () => ({
  revision: 7,
  root: "/games",
  codexControlSocket: SOCKET,
  projectInstructions: { ada: "/ada/docs/roles/ada.md" },
  roles: [
    role("games", { cwd: "/games" }, { harness: "claude", conversation: id(1) }),
    role(
      "ada/tech",
      { cwd: "/ada", instructions: "/ada/docs/roles/tech.md" },
      { harness: "claude", conversation: id(2), clearedFrom: [id(8)] },
      { harness: "claude", conversation: id(3) },
      { harness: "codex", conversation: id(4), codexResetFrom: [id(9)] },
    ),
    role("ada/art", { cwd: "/ada" }),
  ],
});
const list = () => coordinationKit(fixture()).sessionList();

test("sessions are selected by role, project, session name and harness, by default all of them", () => {
  const found = list();
  const select = (selection: Partial<Parameters<typeof selectedSessions>[1]>) =>
    selectedSessions(found, { addresses: [], names: [], ...selection });
  assert.deepEqual(select({}), ["ada-tech", "ada-tech-2", "ada-tech-3", "games"]);
  assert.deepEqual(select({ names: ["games", "ada-tech", "games"] }), ["ada-tech", "games"]);
  assert.deepEqual(select({ addresses: ["ada/tech"] }), ["ada-tech", "ada-tech-2", "ada-tech-3"]);
  assert.deepEqual(select({ addresses: ["ada"] }), ["ada-tech", "ada-tech-2", "ada-tech-3"]);
  assert.deepEqual(select({ addresses: ["ada/art"], names: ["games"] }), ["games"]);
  assert.deepEqual(select({ addresses: ["ada/tech"], harness: "codex" }), ["ada-tech-3"]);
  assert.deepEqual(select({ harness: "claude" }), ["ada-tech", "ada-tech-2", "games"]);
  assert.throws(() => select({ names: ["ada/tech"] }), { code: "session-unknown" });
  assert.throws(() => select({ addresses: ["nobody"] }), { code: "address-unknown" });
  // The registry's key of a session is no address.
  assert.throws(() => select({ addresses: ["ada-tech-2"] }), {
    code: "address-unknown",
    message: "there is no project ada-tech-2; session list prints the addresses",
  });
  const roles = (selection: Partial<Parameters<typeof selectedRoles>[1]>) =>
    selectedRoles(found, { addresses: [], names: [], ...selection }).map(({ address }) => address);
  assert.deepEqual(roles({}), ["games", "ada/tech", "ada/art"]);
  assert.deepEqual(roles({ names: ["ada-tech", "ada-tech-2"] }), ["ada/tech"]);
  assert.deepEqual(roles({ addresses: ["ada/art"] }), ["ada/art"]);
  assert.deepEqual(roles({ addresses: ["ada"] }), ["ada/tech", "ada/art"]);
  assert.deepEqual(roles({ addresses: ["ada"], harness: "codex" }), ["ada/tech"]);
});

test("a planned session is unaffected by other sessions, its lead or the proof of its process", () => {
  const changed = (change: (tech: FixtureRole) => unknown) => {
    const state = fixture();
    change(state.roles[1]!);
    return sameSession(list(), coordinationKit(state).sessionList(), "ada-tech-2");
  };
  assert.equal(
    changed((tech) => tech.sessions.pop()),
    true,
  );
  assert.equal(
    changed((tech) => tech.sessions.shift()),
    true,
  );
  assert.equal(
    changed((tech) => (tech.sessions[1]!.conversation = id(5))),
    false,
  );
  assert.equal(
    changed((tech) => tech.sessions.splice(1, 1)),
    false,
  );
  const proof = { conversation: id(3), cwd: "/ada", pid: 1, startTime: "1" };
  assert.equal(
    changed((tech) => (tech.sessions[1]!.frontend = proof)),
    true,
  );
});

test("a session launches only when the session check knows its conversation", () => {
  const entry = (name: string) => sessionEntry(list(), name);
  const { conversation, harness } = entry("ada-tech");
  const facts = (fields: Partial<SessionCheckEntry> = {}): SessionCheckEntry => ({
    name: "ada-tech",
    address: "ada/tech",
    harness,
    conversation,
    exists: true,
    running: null,
    socket: null,
    items: [],
    lost: [],
    ...fields,
  });
  const decide = (fields: Partial<SessionCheckEntry>, fresh = false) =>
    launchDecision(facts(fields), entry("ada-tech"), fresh, SOCKET);
  assert.deepEqual(decide({}), { create: false });
  assert.deepEqual(decide({ exists: false }), { create: true });
  assert.deepEqual(decide({}, true), { create: true });
  const refused = (decision: object, reason: RegExp) =>
    assert.match((decision as { reason: string }).reason, reason);
  refused(decide({ exists: null }), /exists is unknown/);
  refused(decide({ conversation: id(5) }), /does not list the session/);
  refused(launchDecision(undefined, entry("ada-tech"), false, SOCKET), /does not list the session/);
  const codex = entry("ada-tech-3");
  const codexFacts = { harness: codex.harness, conversation: codex.conversation };
  const decideCodex = (fields: Partial<SessionCheckEntry>) =>
    launchDecision(facts({ ...codexFacts, socket: true, ...fields }), codex, true, SOCKET);
  assert.deepEqual(decideCodex({}), { create: false });
  refused(decideCodex({ socket: false }), /control socket does not answer/);
  refused(
    decideCodex({ exists: false }),
    /session remove ada\/tech --harness codex, then session start/,
  );
  // Where Vibe saves its conversations cannot be read.
  const vibe = { ...codex, harness: "vibe" as const };
  assert.deepEqual(
    launchDecision(facts({ ...codexFacts, harness: "vibe", exists: null }), vibe, false, SOCKET),
    { create: false },
  );
});
