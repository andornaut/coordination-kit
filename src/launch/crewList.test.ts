import assert from "node:assert/strict";

import { test } from "vitest";

import type { CrewCheckEntry } from "./coordination.ts";
import {
  launchDecision,
  sameSession,
  selectedCrews,
  selectedSessions,
  sessionEntry,
} from "./crewList.ts";
import { coordinationKit, crew, type FixtureCrew } from "./testing/coordinationKit.ts";
import { id } from "./testing/workspace.ts";

/** Three sessions of ada/tech share one directory, and games is the crew of the root's own app. */
const fixture = () => ({
  revision: 7,
  root: "/games",
  codexControlSocket: "/run/codex.sock",
  appInstructions: { ada: "/ada/docs/crews/ada.md" },
  crews: [
    crew("games", { cwd: "/games" }, { harness: "claude", conversation: id(1) }),
    crew(
      "ada/tech",
      { cwd: "/ada", instructions: "/ada/docs/crews/tech.md" },
      { harness: "claude", conversation: id(2), clearedFrom: [id(8)] },
      { harness: "claude", conversation: id(3) },
      { harness: "codex", conversation: id(4), codexResetFrom: [id(9)] },
    ),
    crew("ada/art", { cwd: "/ada" }),
  ],
});
const list = () => coordinationKit(fixture()).crewList();

test("sessions are selected by crew, app, session name and harness, by default all of them", () => {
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
  // A session name is no address, and the refusal says how to give one.
  assert.throws(() => select({ addresses: ["ada-tech-2"] }), {
    code: "address-unknown",
    message: /--session ada-tech-2$/,
  });
  const crews = (selection: Partial<Parameters<typeof selectedCrews>[1]>) =>
    selectedCrews(found, { addresses: [], names: [], ...selection }).map(({ address }) => address);
  assert.deepEqual(crews({}), ["games", "ada/tech", "ada/art"]);
  assert.deepEqual(crews({ names: ["ada-tech", "ada-tech-2"] }), ["ada/tech"]);
  assert.deepEqual(crews({ addresses: ["ada/art"] }), ["ada/art"]);
  assert.deepEqual(crews({ addresses: ["ada"] }), ["ada/tech", "ada/art"]);
  assert.deepEqual(crews({ addresses: ["ada"], harness: "codex" }), ["ada/tech"]);
});

test("a planned session is unaffected by other sessions, its lead or its Vibe evidence", () => {
  const changed = (change: (tech: FixtureCrew) => unknown) => {
    const state = fixture();
    change(state.crews[1]!);
    return sameSession(list(), coordinationKit(state).crewList(), "ada-tech-2");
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

test("a session launches only when the crew check knows its conversation", () => {
  const entry = (name: string) => sessionEntry(list(), name);
  const { conversation, harness } = entry("ada-tech");
  const facts = (fields: Partial<CrewCheckEntry> = {}): CrewCheckEntry => ({
    name: "ada-tech",
    crew: "ada/tech",
    harness,
    conversation,
    exists: true,
    running: null,
    socket: null,
    items: [],
    lost: [],
    ...fields,
  });
  const decide = (fields: Partial<CrewCheckEntry>, fresh = false) =>
    launchDecision(facts(fields), entry("ada-tech"), fresh);
  assert.deepEqual(decide({}), { create: false });
  assert.deepEqual(decide({ exists: false }), { create: true });
  assert.deepEqual(decide({}, true), { create: true });
  const refused = (decision: object, reason: RegExp) =>
    assert.match((decision as { reason: string }).reason, reason);
  refused(decide({ exists: null }), /exists is unknown/);
  refused(decide({ conversation: id(5) }), /does not list the session/);
  refused(launchDecision(undefined, entry("ada-tech"), false), /does not list the session/);
  const codex = entry("ada-tech-3");
  const codexFacts = { harness: codex.harness, conversation: codex.conversation };
  const decideCodex = (fields: Partial<CrewCheckEntry>) =>
    launchDecision(facts({ ...codexFacts, socket: true, ...fields }), codex, true);
  assert.deepEqual(decideCodex({}), { create: false });
  refused(decideCodex({ socket: false }), /control socket does not answer/);
  refused(decideCodex({ exists: false }), /crew leave ada-tech-3, then crew start/);
  // Vibe proves a conversation only while its frontend runs.
  const vibe = { ...codex, harness: "vibe" as const };
  assert.deepEqual(
    launchDecision(facts({ ...codexFacts, harness: "vibe", exists: null }), vibe, false),
    { create: false },
  );
});
