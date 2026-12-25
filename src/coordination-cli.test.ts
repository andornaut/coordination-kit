import assert from "node:assert/strict";

import { test } from "vitest";

import {
  ckJson,
  coordinationCheck,
  countCoordination,
  crewCheck,
  joinCrew,
  launchDecision,
  normaliseCrewList,
  pendingQuestionSessions,
  readCoordinationStore,
  readCrewList,
  sameSession,
  selectedCrews,
  selectedSessions,
  sessionEntry,
  staleServerProblems,
  wakeControl,
  workspaceLayout,
} from "./coordination-cli.ts";
import { coordinationKit, crew } from "./testing/coordination-kit.ts";
import { id } from "./testing/workspace.ts";
import type { CkPort, CrewCheckEntry, Env, ProcessResult } from "./types.ts";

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
const raw = (): any => JSON.parse(coordinationKit(fixture())("/games", ["crew", "list"]).stdout!);
const list = () => normaliseCrewList(raw());

test("the crew list is keyed by crew and session and supplies the layout", () => {
  const found = list();
  assert.equal(found.revision, 7);
  assert.equal(found.codexControlSocket, "/run/codex.sock");
  assert.deepEqual(workspaceLayout(found), { root: "/games", stateDir: "/games/.workspace-kit" });
  assert.deepEqual(found.apps, {
    games: { instructions: null },
    ada: { instructions: "/ada/docs/crews/ada.md" },
  });
  assert.deepEqual(found.crews["ada/tech"]?.sessions, ["ada-tech", "ada-tech-2", "ada-tech-3"]);
  assert.equal(found.crews["ada/tech"]?.instructions, "/ada/docs/crews/tech.md");
  assert.deepEqual(found.crews["ada/art"]?.sessions, []);
  assert.deepEqual(found.sessions["ada-tech-3"], {
    name: "ada-tech-3",
    crew: "ada/tech",
    app: "ada",
    harness: "codex",
    conversation: id(4),
    lead: false,
    clearedFrom: [],
    codexResetFrom: [id(9)],
    frontend: null,
    cwd: "/ada",
    codexNativeCwd: "/ada",
    claudeLaunchCwd: "/ada",
  });
  assert.equal(found.sessions["ada-tech"]?.lead, true);
});

test("a crew list that breaks the contract is refused", () => {
  const proof = { conversation: id(1), cwd: "/games", pid: 12, startTime: "1001" };
  for (const [change, detail] of [
    [(value) => (value.schema = 2), /schema/],
    [(value) => (value.revision = -1), /revision/],
    [(value) => (value.root = "games"), /root/],
    [(value) => delete value.stateDir, /stateDir/],
    [(value) => delete value.codexControlSocket, /codexControlSocket/],
    [(value) => (value.apps = {}), /apps/],
    [(value) => (value.apps[0].app = "Games"), /app Games/],
    [(value) => (value.apps[0].instructions = "docs/a.md"), /app games: invalid instructions/],
    [(value) => (value.crews = {}), /crews/],
    [(value) => value.crews.push(value.crews[2]), /: ada\/art$/],
    [(value) => (value.crews[0].app = "unlisted"), /games/],
    [(value) => (value.crews[0].cwd = "."), /games/],
    [(value) => (value.crews[0].codexNativeCwd = "/other"), /games/],
    [(value) => delete value.crews[0].claudeLaunchCwd, /games/],
    [(value) => (value.crews[1].claudeLaunchCwd = "/games"), /ada\/tech: only the crew of a/],
    [(value) => delete value.crews[0].instructions, /games: invalid instructions/],
    [(value) => (value.crews[0].sessions[0].name = "ada-tech"), /ada\/tech: session ada-tech/],
    [(value) => (value.crews[0].sessions[0].harness = "other"), /games: session games/],
    [(value) => (value.crews[0].sessions[0].conversation = "x"), /games: session games/],
    [(value) => (value.crews[0].sessions[0].conversation = id(2)), /ada\/tech: session ada-tech/],
    [(value) => (value.crews[0].sessions[0].lead = false), /games: session games/],
    [(value) => (value.crews[0].sessions[0].clearedFrom = [id(5), id(5)]), /session games/],
    [(value) => delete value.crews[0].sessions[0].codexResetFrom, /session games/],
    [(value) => delete value.crews[0].sessions[0].frontend, /session games/],
    [
      (value) => (value.crews[0].sessions[0].frontend = { ...proof, startTime: 1001 }),
      /session games/,
    ],
  ] as [(value: any) => unknown, RegExp][]) {
    const value = raw();
    change(value);
    assert.throws(
      () => normaliseCrewList(value),
      (error: Error) =>
        /Unexpected coordination-kit crew list output/.test(error.message) &&
        detail.test(error.message),
      String(change),
    );
  }
  const valid = raw();
  valid.crews[0].sessions[0].frontend = proof;
  assert.deepEqual(normaliseCrewList(valid).sessions.games?.frontend, proof);
});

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
  const changed = (change: (tech: any) => unknown) => {
    const value = raw();
    change(value.crews[1]);
    return sameSession(list(), normaliseCrewList(value), "ada-tech-2");
  };
  assert.equal(
    changed((tech) => tech.sessions.pop()),
    true,
  );
  assert.equal(
    changed((tech) => {
      tech.sessions.shift();
      tech.sessions[0]!.lead = true;
    }),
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
});

test("the CLI port runs as the workspace operator and reports failures", () => {
  const seen: unknown[] = [];
  const ports = {
    env: {
      PATH: "/bin",
      CLAUDE_CODE_SESSION_ID: "a",
      CODEX_THREAD_ID: "b",
      VIBE_SESSION: "1",
      WORKSPACE_KIT_MISTRAL_CREW: "old",
    },
    ck: (root: string, args: string[], env?: Env) => {
      seen.push({ root, args, env });
      return { status: 0, stdout: JSON.stringify(raw()) };
    },
  };
  assert.equal(readCrewList(ports, "/games").revision, 7);
  assert.deepEqual(seen, [{ root: "/games", args: ["crew", "list"], env: { PATH: "/bin" } }]);
  assert.throws(() => readCrewList(ports, "/elsewhere"), /reported root \/games for \/elsewhere/);
  const read = (reply: ProcessResult) => ckJson({ ck: () => reply }, "/", ["crew", "list"]);
  assert.throws(
    () => read({ status: 1, stderr: "coordination-kit: busy\n" }),
    /coordination-kit crew list failed: coordination-kit: busy$/,
  );
  assert.throws(() => read({ status: 0, stdout: "text" }), /printed invalid JSON/);
});

test("the store gives crew counts, stale wake servers and the wake pause", () => {
  const state = {
    ...fixture(),
    paused: true,
    coordination: {
      pendingQuestions: [{ id: "q-1", crew: "ada/tech", session: "ada-tech" }],
      unread: [{ id: "m-1", from: "games", to: "ada/tech", session: null, wake: null }],
      staleServers: [{ session: "ada-tech-2", crew: "ada/tech", wake: "w", at: "2026-12-20" }],
    },
  };
  const store = readCoordinationStore({ ck: coordinationKit(state) }, "/games");
  assert.equal(store.paused, true);
  assert.deepEqual(countCoordination(["games", "ada/tech", "ada/art"], store), {
    status: "available",
    crews: {
      games: { pendingQuestions: 0, unread: 0 },
      "ada/tech": { pendingQuestions: 1, unread: 1 },
      "ada/art": { pendingQuestions: 0, unread: 0 },
    },
  });
  const [stale, ...others] = staleServerProblems(list(), store, ["ada-tech", "ada-tech-2"]);
  assert.deepEqual([stale?.code, stale?.subject], ["wake-server-stale", "ada-tech-2"]);
  assert.deepEqual(others, []);
  assert.deepEqual(staleServerProblems(list(), store, ["ada-tech"]), []);
});

test("an unavailable or unexpected Coordination Kit status leaves the store unknown", () => {
  const status = (fields: Record<string, unknown> = {}): ProcessResult => ({
    status: 0,
    stdout: JSON.stringify({
      schema: 5,
      root: "/games",
      filters: { addresses: [] },
      store: { status: "available" },
      pendingQuestions: [],
      unread: [],
      staleServers: [],
      complete: true,
      wakes: { paused: false },
      ...fields,
    }),
  });
  const read = (reply: ProcessResult) => readCoordinationStore({ ck: () => reply }, "/games");
  const count = (reply: ProcessResult) => countCoordination(["ada/tech"], read(reply));
  assert.deepEqual(count(status({ store: { status: "absent" } })), {
    status: "absent",
    crews: { "ada/tech": { pendingQuestions: 0, unread: 0 } },
  });
  const corrupt = status({ store: { status: "unavailable", reason: "journal-corrupt" } });
  for (const [reply, reason] of [
    [corrupt, "store unavailable: journal-corrupt"],
    [{ status: 1, stderr: "coordination-kit: journal-busy\n" }, "coordination-kit: journal-busy"],
    [{ status: 2, stdout: "", stderr: "" }, "exit 2"],
    [{ status: 0, stdout: "{" }, "printed invalid JSON"],
    ...(
      [
        ["schema", { schema: 3 }],
        ["store", { store: { status: "fine" } }],
        ["unread", { unread: [{ id: "m" }] }],
        ["pendingQuestions", { pendingQuestions: [{ id: "q" }] }],
        ["root", { root: "games" }],
        ["filters", { filters: { addresses: [1] } }],
        ["staleServers", { staleServers: [{ crew: "ada/tech" }] }],
        ["complete", { complete: undefined }],
        ["wakes", { wakes: {} }],
      ] as [string, Record<string, unknown>][]
    ).map(([field, fields]): [ProcessResult, string] => [
      status(fields),
      `Unexpected coordination-kit status output: ${field}`,
    ]),
  ] as [ProcessResult, string][]) {
    assert.deepEqual(
      count(reply),
      {
        status: "unavailable",
        reason,
        crews: { "ada/tech": { pendingQuestions: null, unread: null } },
      },
      reason,
    );
  }
  // A printed report gives the wake pause even when the store is unavailable; no report gives none.
  assert.equal(read(corrupt).paused, false);
  assert.equal(read({ status: 1, stderr: "busy" }).paused, null);
});

test("sessions with a pending question come from the question list", () => {
  const question = (session: string | null, state: string) => ({
    id: `q-${session}`,
    crew: "ada/tech",
    session,
    state,
  });
  const ck = coordinationKit({
    ...fixture(),
    questions: [
      question("ada-tech", "pending"),
      question("games", "answered"),
      question(null, "pending"),
    ],
  });
  assert.deepEqual([...pendingQuestionSessions({ ck }, "/games")], ["ada-tech"]);
  assert.deepEqual(ck.calls[0]?.args, ["question", "list", "--state", "pending"]);
  for (const value of [{ questions: [] }, { schema: 1, questions: [{ id: "q" }] }]) {
    const printed: CkPort = () => ({ status: 0, stdout: JSON.stringify(value) });
    assert.throws(
      () => pendingQuestionSessions({ ck: printed }, "/games"),
      /Unexpected .* question list output/,
    );
  }
});

test("wake control reads the pause from status and requires each transition confirmed", () => {
  const ck = coordinationKit({ ...fixture(), paused: false });
  const wake = wakeControl({ ck }, "/games");
  assert.equal(wake.paused(), false);
  wake.set(true);
  assert.equal(wake.paused(), true);
  wake.set(false);
  assert.deepEqual(
    ck.calls.map(({ args }) => args.join(" ")),
    ["status --format json", "wake pause", "status --format json", "wake resume"],
  );
  const stuck = (stdout: string) => wakeControl({ ck: () => ({ status: 0, stdout }) }, "/");
  assert.throws(() => stuck('{"schema":1,"paused":true}').set(false), /was not confirmed/);
  assert.throws(() => stuck('{"paused":false}').set(false), /Unexpected .* wake output/);
});

test("a status report that Coordination Kit prints with a failing exit code still gives its facts", () => {
  const ck = coordinationKit({ ...fixture(), paused: true });
  const printed = ck("/games", ["status", "--format", "json"], {});
  const store = readCoordinationStore({ ck: () => ({ ...printed, status: 3 }) }, "/games");
  assert.deepEqual([store.status, store.paused], ["available", true]);
  const refused = {
    status: 3,
    stdout: "",
    stderr: '{"error":"store-unreadable","reason":"no access"}',
  };
  assert.equal(
    readCoordinationStore({ ck: () => refused }, "/games").reason,
    "no access (store-unreadable)",
  );
});

test("the crew check carries its problems, items and exit status", () => {
  const work = { items: ["ada:ada-0001"], lost: [{ item: "ada:ada-0002", session: "ada-tech" }] };
  const ck = coordinationKit({
    ...fixture(),
    failures: { "ada-tech": "conversation-missing" },
    work: { "ada-tech-2": work },
  });
  const report = crewCheck({ ck }, "/games", ["ada/tech"]);
  assert.deepEqual(ck.calls[0]?.args, ["crew", "check", "ada/tech"]);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.sessions.map(({ exists, items, lost, name }) => [name, exists, items, lost]),
    [
      ["ada-tech", false, [], []],
      ["ada-tech-2", true, work.items, work.lost],
      ["ada-tech-3", true, [], []],
    ],
  );
  assert.deepEqual(
    report.problems.map(({ code, subject }) => [code, subject]),
    [["conversation-missing", "ada-tech"]],
  );
  const reply = (status: number, fields: object) => ({
    ck: () => ({
      status,
      stdout: JSON.stringify({
        schema: 1,
        ok: true,
        revision: 3,
        problems: [],
        warnings: [],
        sessions: report.sessions,
        ...fields,
      }),
    }),
  });
  assert.equal(crewCheck(reply(0, {}), "/games", []).ok, true);
  const missing = { code: "conversation-missing", message: "m" };
  for (const [status, fields] of [
    [1, {}],
    [1, { ok: false }],
    [0, { ok: false }],
    [0, { problems: [missing] }],
    [1, { ok: false, problems: [{ code: "x" }] }],
    [1, { ok: false, problems: [{ ...missing, line: 0 }] }],
    [0, { warnings: undefined }],
    [0, { schema: 2 }],
    [0, { sessions: undefined }],
    [0, { sessions: [{ ...report.sessions[0], items: undefined }] }],
    [0, { sessions: [{ ...report.sessions[0], lost: [{ item: "ada:x" }] }] }],
    [0, { sessions: [{ ...report.sessions[0], exists: "yes" }] }],
  ] as [number, object][]) {
    assert.throws(
      () => crewCheck(reply(status, fields), "/games", []),
      /Unexpected coordination-kit crew check output/,
      JSON.stringify(fields),
    );
  }
  const failing = (result: ProcessResult) => () => crewCheck({ ck: () => result }, "/", []);
  assert.throws(failing({ status: 2, stderr: "usage\n" }), /crew check failed: usage$/);
  assert.throws(failing({ status: 1, stdout: "not json" }), /crew check printed invalid JSON/);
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
  refused(decideCodex({ exists: false }), /crew leave ada-tech-3, then start/);
  // Vibe proves a conversation only while its frontend runs.
  const vibe = { ...codex, harness: "mistral" as const };
  assert.deepEqual(
    launchDecision(facts({ ...codexFacts, harness: "mistral", exists: null }), vibe, false),
    { create: false },
  );
});

test("joining a crew returns the session's name, items and losses, and needs its exact receipt", () => {
  const work = { items: ["ada:ada-0001"], lost: [] };
  const ck = coordinationKit({ ...fixture(), work: { "ada-tech": work } });
  const session = { crew: "ada/tech", harness: "claude" as const };
  assert.deepEqual(joinCrew({ ck }, "/games", { ...session, conversation: id(2) }), {
    name: "ada-tech",
    ...work,
  });
  assert.deepEqual(ck.calls[0]?.args, [
    "crew",
    "join",
    "ada/tech",
    "--harness",
    "claude",
    "--conversation",
    id(2),
  ]);
  assert.equal(joinCrew({ ck }, "/games", { ...session, conversation: id(5) }).name, "ada-tech-4");
  const receipt = {
    schema: 1,
    crew: "ada/tech",
    session: { name: "ada-tech", harness: "claude", conversation: id(2) },
    ...work,
  };
  for (const change of [
    { schema: 2 },
    { crew: "games" },
    { items: undefined },
    { session: { ...receipt.session, conversation: id(3) } },
    { session: { ...receipt.session, harness: "codex" } },
    { session: { ...receipt.session, name: "" } },
  ]) {
    const reply = { status: 0, stdout: JSON.stringify({ ...receipt, ...change }) };
    assert.throws(
      () => joinCrew({ ck: () => reply }, "/games", { ...session, conversation: id(2) }),
      /Unexpected coordination-kit crew join output/,
      JSON.stringify(change),
    );
  }
});

test("coordination check returns its report on exit 0 or 1 and an error otherwise", () => {
  const check = (result: ProcessResult) => coordinationCheck({ ck: () => result }, "/");
  const report = (ok: boolean, fields = {}) =>
    JSON.stringify({ schema: 1, ok, apps: [], problems: [], warnings: [], ...fields });
  const missing = {
    code: "instructions-missing",
    message: "crew ada/art has no instructions",
    subject: "ada",
    path: "../docs/crews/art.md",
  };
  const failed = check({ status: 1, stdout: report(false, { problems: [missing] }) });
  assert.deepEqual("error" in failed ? failed : failed.problems, [missing]);
  const deprecated = { code: "config-deprecated", message: "m", path: "coordination-kit.json" };
  const warned = check({ status: 0, stdout: report(true, { warnings: [deprecated] }) });
  assert.deepEqual("error" in warned ? warned : warned.warnings, [deprecated]);
  for (const [status, stdout] of [
    [1, report(true)],
    [1, report(false)],
    [0, report(true, { warnings: [{}] })],
    [0, "not json"],
  ] as [number, string][]) {
    assert.deepEqual(check({ status, stdout }), {
      error: `unexpected coordination-kit check output (exit ${status})`,
    });
  }
  assert.deepEqual(check({ status: 3, stdout: "", stderr: '{"error":"config-missing"}' }), {
    error: "config-missing",
  });
});
