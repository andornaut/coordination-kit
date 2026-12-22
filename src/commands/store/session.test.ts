import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { runningServer, writeTranscript } from "../../adapters/claude/testFixture.ts";
import { sessionWakeFiles, wakeFilePath, wakeServerPath } from "../../adapters/shared/wakeFile.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { makeFixture, TEST_CLOCK } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/crews.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { messageStatus } from "../../store/messages/messages.ts";
import { storeJoin } from "../../store/sessions/service.ts";
import {
  ART,
  COORDINATOR,
  GAME,
  storeFixture,
  TECH,
  TECH_CODEX,
  withStore,
} from "../../store/testStore.ts";
import type { Actor } from "../../store/types.ts";
import { cliAt } from "../../testCli.ts";

const KIT = "art-kit";
const KIT_CLAUDE = "00000000-0000-4000-8000-0000000000c7";
const KIT_CODEX = "00000000-0000-4000-8000-0000000000d7";
const TECH_CREW = "archies-dog-walks/tech";
const CHIBI = "chibis-way-home/tech";
const STRANGER = "00000000-0000-4000-8000-0000000000e9";
const FRESH_CODEX = "00000000-0000-4000-8000-0000000000ea";
const CLEARED = "00000000-0000-4000-8000-0000000000f1";
const CLEARED_AGAIN = "00000000-0000-4000-8000-0000000000f2";

/** The store fixture plus the kit crew's sessions: art-kit on Claude, then art-kit-2 on Codex. */
function setup() {
  const fixture = storeFixture((sessions) => {
    sessions.push(
      { conversation: KIT_CLAUDE, crew: KIT },
      { conversation: KIT_CODEX, crew: KIT, harness: "codex" },
    );
  });
  for (const { path } of Object.values(fixture.layout.config.apps)) {
    mkdirSync(resolve(fixture.root, path), { recursive: true });
  }
  const claude = (id: string) =>
    cliAt(fixture.root, fixture.base, { CLAUDE_CODE_SESSION_ID: id, PATH: process.env.PATH });
  const codex = (id: string) =>
    cliAt(fixture.root, fixture.base, { CODEX_THREAD_ID: id, PATH: process.env.PATH });
  const read = <T>(body: (store: Store) => T): T => withStore(fixture.layout, body);
  return {
    ...fixture,
    claude,
    codex,
    coordinator: claude(COORDINATOR),
    kit: claude(KIT_CLAUDE),
    operator: cliAt(fixture.root, fixture.base, { PATH: process.env.PATH }),
    read,
    stranger: claude(STRANGER),
    tech: claude(TECH),
    /** Append raw events, as any writer of the journal would have recorded them. */
    append(actor: Actor, events: readonly { kind: string; key: string; payload: object }[]) {
      read((store) => {
        for (const event of events) {
          store.append({ ...event, actor, payload: { ...event.payload } });
        }
      });
    },
  };
}

describe("crew join", () => {
  it("resumes a member, records its start and prints counts, items and the next command", async () => {
    const { append, coordinator, kit, read, root } = setup();
    append({ conversation: KIT_CLAUDE, crew: KIT }, [
      {
        key: "hold.set:k-1",
        kind: "hold.set",
        payload: { id: "k-1", reason: "Paused", crew: KIT, scope: "crew" },
      },
    ]);
    await kit("question", "open", "--title", "Ship it?");
    await coordinator("msg", "send", "--to", KIT, "--body", "Hello.");
    // The root's managed section of a workspace refreshes on each join.
    const managed = [
      "<!-- BEGIN coordination-kit: standalone -->",
      "Old section.",
      "<!-- END coordination-kit: standalone -->",
      "",
    ].join("\n");
    writeFileSync(join(root, "AGENTS.md"), managed);
    const first = await kit("crew", "join");
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("## Coordination Kit for ");
    expect(first.json).toEqual({
      counts: { holds: 1, inbox: 1, questions: 1 },
      crew: KIT,
      instructions: [{ action: "update", path: join(realpathSync(root), "AGENTS.md") }],
      items: [],
      joined: false,
      lost: [],
      next: "msg inbox",
      schema: 1,
      session: {
        conversation: KIT_CLAUDE,
        harness: "claude",
        joinedAt: expect.any(String),
        lead: true,
        name: KIT,
      },
    });
    const starts = () =>
      read((store) => store.events().filter(({ kind }) => kind === "session.started"));
    expect(starts().at(-1)?.payload).toEqual({
      harness: "claude",
      conversation: KIT_CLAUDE,
      crew: KIT,
      session: KIT,
      version: expect.any(String),
    });
    const second = await kit("crew", "join", KIT);
    expect(second.code, second.err).toBe(EXIT_OK);
    expect(starts()).toHaveLength(2);
  });

  it("counts only the messages the joining session would take", async () => {
    const { codex, coordinator, layout } = setup();
    await coordinator("msg", "send", "--to", KIT, "--body", "Hello.");
    // The lead runs, so the crew's message is not the second session's.
    await runningServer(layout, KIT);
    expect((await codex(KIT_CODEX)("crew", "join")).json).toMatchObject({
      counts: { inbox: 0 },
      next: null,
    });
  });

  it("prints the session's items and those taken from it since its start, once", async () => {
    const { append, kit, operator } = setup();
    const taken = (id: string, session: string, conversation: string) => ({
      key: `work.taken:${id}:${session}`,
      kind: "work.taken",
      payload: { conversation, harness: "claude", id, repository: KIT, session },
    });
    append({ conversation: KIT_CLAUDE, crew: KIT }, [
      taken("ak-0001", KIT, KIT_CLAUDE),
      taken("ak-0001", "art-kit-2", KIT_CODEX),
      taken("ak-0002", KIT, KIT_CLAUDE),
    ]);
    expect((await kit("crew", "join")).json).toMatchObject({
      items: [`${KIT}:ak-0002`],
      lost: [{ item: `${KIT}:ak-0001`, session: "art-kit-2" }],
      next: `work show ${KIT}:ak-0002`,
    });
    expect((await kit("crew", "join")).json).toMatchObject({ lost: [] });
    expect((await operator("crew", "check", KIT)).json).toMatchObject({
      sessions: [
        { items: [`${KIT}:ak-0002`], lost: [], name: KIT },
        { items: [`${KIT}:ak-0001`], lost: [], name: "art-kit-2" },
      ],
    });
  });

  it("counts active app holds", async () => {
    const { append, tech } = setup();
    const actor = { conversation: COORDINATOR, crew: "game-coordinator" };
    const scope = `app:${GAME}`;
    append(actor, [
      {
        key: "hold.set:historical",
        kind: "hold.set",
        payload: { id: "historical", reason: "Earlier hold.", crew: actor.crew, scope },
      },
    ]);
    expect((await tech("crew", "join")).json).toMatchObject({ counts: { holds: 1 }, next: null });
    append(actor, [
      { key: "hold.released:historical", kind: "hold.released", payload: { id: "historical" } },
    ]);
    expect((await tech("crew", "join")).json).toMatchObject({ counts: { holds: 0 } });
  });

  it("adds a session under the next free name; the longest-joined is the lead", async () => {
    const { codex, layout, stranger } = setup();
    const before = readRegistry(layout);
    const first = await stranger("crew", "join", CHIBI);
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({
      crew: CHIBI,
      joined: true,
      session: { conversation: STRANGER, harness: "claude", lead: true, name: "chibi-tech" },
    });
    const second = await codex(FRESH_CODEX)("crew", "join", CHIBI);
    expect(second.json).toMatchObject({
      joined: true,
      session: { harness: "codex", lead: false, name: "chibi-tech-2" },
    });
    expect(readRegistry(layout)).toMatchObject({
      revision: before.revision + 2,
      sessions: [
        ...before.sessions,
        { conversation: STRANGER, crew: CHIBI, harness: "claude", name: "chibi-tech" },
        { conversation: FRESH_CODEX, crew: CHIBI, harness: "codex", name: "chibi-tech-2" },
      ],
    });
    expect((await stranger("crew", "join")).json).toMatchObject({ joined: false });
    expect((await stranger("crew", "join", "chibis-way-home/art")).err).toBe(
      `{"error":"session-in-crew","reason":"${CHIBI}"}\n`,
    );
  });

  it("joins beside a session that joined since the registry was read", async () => {
    const { layout } = setup();
    const env = { CLAUDE_CODE_SESSION_ID: STRANGER, PATH: process.env.PATH };
    const joined = await storeJoin(
      { clock: TEST_CLOCK, env, layout },
      {
        address: CHIBI,
        prepare: () => {
          updateRegistry(TEST_CLOCK, layout, null, ({ sessions }) => {
            sessions.push({
              conversation: FRESH_CODEX,
              crew: CHIBI,
              harness: "codex",
              joinedAt: TEST_CLOCK().toISOString(),
              name: "chibi-tech",
            });
          });
        },
        version: "0.0.0",
      },
    );
    expect(joined).toMatchObject({ joined: true, session: { lead: false, name: "chibi-tech-2" } });
    expect(readRegistry(layout).sessions.slice(-2)).toMatchObject([
      { conversation: FRESH_CODEX, name: "chibi-tech" },
      { conversation: STRANGER, name: "chibi-tech-2" },
    ]);
  });

  it("writes the first registry when a workspace has none", async () => {
    const { root } = makeFixture();
    const env = { CODEX_THREAD_ID: FRESH_CODEX, PATH: process.env.PATH };
    const joined = await cliAt(root, root, env)("crew", "join", "game-coordinator");
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(readRegistry(loadLayout(root))).toMatchObject({
      revision: 1,
      sessions: [{ conversation: FRESH_CODEX, crew: "game-coordinator", harness: "codex" }],
    });
  });

  it("names the unconfigured crew after a single-crew app gains crews", async () => {
    const { kit, layout, operator, root } = setup();
    const configPath = join(root, "coordination-kit.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      apps: Record<string, Record<string, unknown>>;
    };
    config.apps[KIT] = {
      ...config.apps[KIT],
      defaultCrew: "coordinator",
      crews: ["coordinator", "review"],
    };
    writeFileSync(configPath, `${JSON.stringify(config)}\n`);
    const refusal = `{"error":"registry-crew-unconfigured","reason":"${KIT}"}\n`;
    expect(await kit("crew", "join", `${KIT}/coordinator`)).toMatchObject({
      code: EXIT_REFUSED,
      err: refusal,
    });
    expect(await operator("crew", "list")).toMatchObject({ code: EXIT_REFUSED, err: refusal });
    const registry = JSON.parse(readFileSync(layout.registryFile, "utf8")) as {
      sessions: { crew: string }[];
    };
    for (const session of registry.sessions.filter(({ crew }) => crew === KIT)) {
      session.crew = `${KIT}/coordinator`;
    }
    writeFileSync(layout.registryFile, `${JSON.stringify(registry)}\n`);
    const joined = await kit("crew", "join", `${KIT}/coordinator`);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({ crew: `${KIT}/coordinator`, joined: false });
  });

  it("refuses a plain shell, an unknown caller and a wrong target", async () => {
    const { base, kit, layout, operator, root, stranger } = setup();
    const before = readRegistry(layout);
    expect((await operator("crew", "join", KIT)).err).toBe('{"error":"session-required"}\n');
    expect((await stranger("crew", "join")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await stranger("crew", "join", GAME)).err).toContain('"error":"crew-ambiguous"');
    expect((await stranger("crew", "join", TECH_CREW, "--default-crew")).code).toBe(EXIT_USAGE);
    expect((await stranger("crew", "join", "--default-crew")).code).toBe(EXIT_USAGE);
    expect((await stranger("crew", "join", "unknown-app")).err).toBe(
      '{"error":"crew-unconfigured"}\n',
    );
    expect((await stranger("crew", "join", `${KIT}/tech`)).err).toBe(
      '{"error":"crew-unconfigured"}\n',
    );
    expect((await kit("crew", "join", TECH_CREW)).err).toBe(
      `{"error":"session-in-crew","reason":"${KIT}"}\n`,
    );
    expect((await stranger("crew", "join", "Bad App")).code).toBe(EXIT_USAGE);
    expect((await stranger("crew", "join", KIT, TECH_CREW)).code).toBe(EXIT_USAGE);
    expect((await stranger("crew", "join", KIT, "--mistral-hook", "--default-crew")).code).toBe(
      EXIT_USAGE,
    );
    const both = cliAt(root, base, {
      CLAUDE_CODE_SESSION_ID: KIT_CLAUDE,
      CODEX_THREAD_ID: TECH_CODEX,
    });
    expect((await both("crew", "join")).err).toBe('{"error":"caller-ambiguous"}\n');
    expect(readRegistry(layout)).toEqual(before);
  });
});

describe("crew join for another session", () => {
  const record = (...extra: string[]) => [
    "crew",
    "join",
    CHIBI,
    "--harness",
    "codex",
    "--conversation",
    FRESH_CODEX,
    ...extra,
  ];

  it("adds or resumes the session and records its start, as the operator or the root app", async () => {
    const { coordinator, layout, operator, read } = setup();
    const added = await operator(...record());
    expect(added.code, added.err).toBe(EXIT_OK);
    expect(added.json).toMatchObject({
      crew: CHIBI,
      items: [],
      joined: true,
      lost: [],
      session: { conversation: FRESH_CODEX, harness: "codex", lead: true, name: "chibi-tech" },
    });
    expect(added.json).not.toHaveProperty("instructions");
    expect(sessionNamed(readRegistry(layout), "chibi-tech")).toMatchObject({ crew: CHIBI });
    expect((await coordinator(...record())).json).toMatchObject({ joined: false });
    const starts = read((store) =>
      store
        .events()
        .filter(
          ({ kind, payload }) => kind === "session.started" && payload.session === "chibi-tech",
        ),
    );
    expect(starts.map(({ payload }) => payload.conversation)).toEqual([FRESH_CODEX, FRESH_CODEX]);
  });

  it("refuses another app's session, an unknown harness, a bad ID and a session of another crew", async () => {
    const { layout, operator, tech } = setup();
    const before = readRegistry(layout);
    expect((await tech(...record())).err).toBe(
      '{"error":"crew-not-authorized","reason":"run as the operator or a session of game-coordinator"}\n',
    );
    const bad = ["crew", "join", CHIBI, "--harness", "gemini", "--conversation", FRESH_CODEX];
    expect(JSON.parse((await operator(...bad)).err)).toMatchObject({ error: "harness-unknown" });
    expect(
      (await operator("crew", "join", CHIBI, "--harness", "codex", "--conversation", "bad")).err,
    ).toBe('{"error":"invalid-conversation-id"}\n');
    expect((await operator("crew", "join", CHIBI, "--harness", "codex")).code).toBe(EXIT_USAGE);
    expect(
      (await operator("crew", "join", CHIBI, "--harness", "codex", "--conversation", ART)).err,
    ).toBe(`{"error":"session-in-crew","reason":"${GAME}/art"}\n`);
    expect(readRegistry(layout)).toEqual(before);
  });
});

describe("crew leave", () => {
  it("removes the session and its wake files, and the next session leads", async () => {
    const { claude, kit, layout } = setup();
    const files = sessionWakeFiles(layout, KIT);
    expect(files).toEqual([
      wakeServerPath(layout, KIT),
      wakeFilePath(layout, KIT),
      wakeFilePath(layout, KIT).replace(/\.json$/u, ".lock"),
    ]);
    for (const path of files) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "{}\n");
    }
    expect(await kit("crew", "leave")).toMatchObject({
      code: EXIT_OK,
      json: { crew: KIT, lead: "art-kit-2", schema: 1, session: KIT },
    });
    expect(sessionNamed(readRegistry(layout), KIT)).toBeUndefined();
    expect(files.filter((path) => existsSync(path))).toEqual([]);
    expect((await kit("crew", "join")).err).toBe('{"error":"caller-unbound"}\n');
    // Joining again takes the freed name behind the new lead.
    expect((await claude(KIT_CLAUDE)("crew", "join", KIT)).json).toMatchObject({
      joined: true,
      session: { lead: false, name: KIT },
    });
  });

  it("returns what the session had taken and wakes the crew for it", async () => {
    const { kit, operator, read } = setup();
    const sent = await operator("msg", "send", "--to", KIT, "--body", "Review.");
    const { id } = (sent.json as { message: { id: string } }).message;
    expect((await kit("msg", "inbox", "--format=json")).json).toMatchObject({
      messages: [{ id, takenBy: KIT }],
    });
    const wakes = () =>
      read((store) => store.events({ kinds: ["wake.claimed", "wake.refused"] }).length);
    const before = wakes();
    await operator("crew", "leave", KIT);
    expect(read((store) => messageStatus(store, id))).toMatchObject({
      state: "sent",
      takenBy: null,
    });
    expect(wakes()).toBe(before + 1);
  });

  it("finishes a leave that stopped after recording it", async () => {
    const { append, layout, operator, read } = setup();
    const { joinedAt } = sessionNamed(readRegistry(layout), KIT)!;
    append({ conversation: null, crew: null }, [
      {
        key: `session.left:${KIT}:${joinedAt}`,
        kind: "session.left",
        payload: { crew: KIT, lead: "art-kit-2", session: KIT },
      },
    ]);
    expect((await operator("crew", "leave", KIT)).json).toMatchObject({ session: KIT });
    expect(sessionNamed(readRegistry(layout), KIT)).toBeUndefined();
    expect(read((store) => store.events({ kinds: ["session.left"] }).length)).toBe(1);
  });

  it("removes sessions from the registry as it is when concurrent leaves write it", async () => {
    const { layout, operator } = setup();
    const results = await Promise.all([
      operator("crew", "leave", KIT),
      operator("crew", "leave", KIT),
      operator("crew", "leave", "art-kit-2"),
    ]);
    expect(results.map(({ code, err }) => [code, err])).toEqual([
      [EXIT_OK, ""],
      [EXIT_OK, ""],
      [EXIT_OK, ""],
    ]);
    const names = readRegistry(layout).sessions.map(({ name }) => name);
    expect(names).not.toContain(KIT);
    expect(names).not.toContain("art-kit-2");
  });

  it("refuses to remove another session known to run, not one only assumed to run", async () => {
    const { base, kit, layout, operator, root } = setup();
    await runningServer(layout, KIT);
    expect((await operator("crew", "leave", KIT)).err).toBe(
      '{"error":"session-running","reason":"art-kit"}\n',
    );
    expect((await kit("crew", "leave")).code).toBe(EXIT_OK);
    // TECH has a conversation and no wake server: it is assumed to run, and can be removed.
    const config = join(base, "claude");
    writeTranscript(join(config, "projects", "fixture"), TECH);
    const assumed = cliAt(root, base, { CLAUDE_CONFIG_DIR: config, PATH: process.env.PATH });
    expect((await assumed("crew", "leave", "archie-tech")).code).toBe(EXIT_OK);
  });

  it("lets the operator or the root app remove another session", async () => {
    const { coordinator, layout, operator, tech } = setup();
    expect((await operator("crew", "leave")).err).toBe('{"error":"session-required"}\n');
    expect((await tech("crew", "leave", KIT)).err).toBe(
      '{"error":"crew-not-authorized","reason":"run as the operator or a session of game-coordinator"}\n',
    );
    expect((await operator("crew", "leave", "nobody")).err).toBe(
      '{"error":"session-unknown","reason":"nobody"}\n',
    );
    expect((await operator("crew", "leave", "art-kit-2")).json).toEqual({
      crew: KIT,
      lead: KIT,
      schema: 1,
      session: "art-kit-2",
    });
    expect((await coordinator("crew", "leave", KIT)).json).toMatchObject({ lead: null });
    expect(readRegistry(layout).sessions.filter(({ crew }) => crew === KIT)).toEqual([]);
  });
});

/** The session setup plus a Claude caller CLEARED whose config directory is in the fixture. */
function clearSetup() {
  const fixture = setup();
  const config = join(fixture.base, "claude-config");
  const env = { CLAUDE_CODE_SESSION_ID: CLEARED, CLAUDE_CONFIG_DIR: config };
  return {
    ...fixture,
    cleared: cliAt(fixture.root, fixture.base, { ...env, PATH: process.env.PATH }),
    env,
    /** A Claude caller `id` with the fixture's config directory. */
    claudeAt: (id: string) =>
      cliAt(fixture.root, fixture.base, {
        ...env,
        CLAUDE_CODE_SESSION_ID: id,
        PATH: process.env.PATH,
      }),
    /** Write the transcript of `session`, CLEARED by default, in `project`, derived from `from`. */
    transcript(from: string | string[], project = "project-a", via = "clear", session = CLEARED) {
      writeTranscript(join(config, "projects", project), session, [from].flat(), via);
    },
  };
}

type ClearSetup = ReturnType<typeof clearSetup>;

describe("the first command after /clear", () => {
  it.each([[["crew", "join"]], [["crew", "join", KIT]], [["msg", "inbox"]]])(
    "%j moves the cleared Claude session to the new conversation",
    async (argv) => {
      const { cleared, kit, layout, transcript } = clearSetup();
      transcript(KIT_CLAUDE);
      const first = await cleared(...argv);
      expect(first.code, first.err).toBe(EXIT_OK);
      if (argv[0] === "crew") {
        expect(first.json).toMatchObject({
          cleared: { from: KIT_CLAUDE },
          crew: KIT,
          joined: false,
          session: { conversation: CLEARED, name: KIT },
        });
      }
      expect(sessionNamed(readRegistry(layout), KIT)).toMatchObject({
        clearedFrom: [KIT_CLAUDE],
        conversation: CLEARED,
      });
      expect((await kit("crew", "join")).err).toBe('{"error":"caller-unbound"}\n');
      const again = await cleared("crew", "join");
      expect(again.code, again.err).toBe(EXIT_OK);
      expect(again.json).not.toHaveProperty("cleared");
    },
  );

  it("follows several clears without a command between them", async () => {
    const MIDDLE = "00000000-0000-4000-8000-0000000000d9";
    const { cleared, layout, transcript } = clearSetup();
    transcript([MIDDLE, KIT_CLAUDE]);
    const first = await cleared("crew", "join");
    expect(first.json).toMatchObject({ cleared: { from: KIT_CLAUDE }, session: { name: KIT } });
    expect(sessionNamed(readRegistry(layout), KIT)).toMatchObject({
      clearedFrom: [KIT_CLAUDE, MIDDLE],
      conversation: CLEARED,
    });
  });

  it.each<{ name: string; prepare: (setup: ClearSetup) => void }>([
    { name: "a missing transcript", prepare: () => {} },
    {
      name: "a fork",
      prepare: ({ transcript }) => transcript(KIT_CLAUDE, "project-a", "fork"),
    },
    {
      name: "a predecessor no session has",
      prepare: ({ transcript }) => transcript(STRANGER),
    },
    {
      name: "two transcripts for the ID",
      prepare: ({ transcript }) => {
        transcript(KIT_CLAUDE);
        transcript(KIT_CLAUDE, "project-b");
      },
    },
    {
      name: "a predecessor only a Codex session has",
      prepare: ({ transcript }) => transcript(KIT_CODEX),
    },
  ])("refuses $name and leaves the registry unchanged", async ({ prepare }) => {
    const fixture = clearSetup();
    prepare(fixture);
    const before = readRegistry(fixture.layout);
    expect((await fixture.cleared("crew", "join")).err).toBe('{"error":"caller-unbound"}\n');
    expect(readRegistry(fixture.layout)).toEqual(before);
  });

  it("records each proven /clear in order", async () => {
    const { base, claudeAt, cleared, layout, root, transcript } = clearSetup();
    const operator = cliAt(root, base, {
      CODEX_CONTROL_SOCKET: "/run/fixture/codex.sock",
      PATH: process.env.PATH,
    });
    const listed = async () => {
      const result = await operator("crew", "list");
      expect(result.err).toBe("");
      const crews = result.json!.crews as {
        address: string;
        sessions: { clearedFrom: string[] }[];
      }[];
      return crews.find(({ address }) => address === KIT)!.sessions[0]!.clearedFrom;
    };
    expect(await listed()).toEqual([]);
    transcript(KIT_CLAUDE);
    expect((await cleared("crew", "join")).code).toBe(EXIT_OK);
    transcript(CLEARED, "project-a", "clear", CLEARED_AGAIN);
    expect((await claudeAt(CLEARED_AGAIN)("msg", "inbox")).code).toBe(EXIT_OK);
    expect(await listed()).toEqual([KIT_CLAUDE, CLEARED]);
    expect(sessionNamed(readRegistry(layout), KIT)?.conversation).toBe(CLEARED_AGAIN);
  });

  it("keeps the newest 16 predecessors", async () => {
    const { cleared, layout, transcript } = clearSetup();
    const older = Array.from(
      { length: 16 },
      (_, n) => `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`,
    );
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.sessions.find(({ name }) => name === KIT)!.clearedFrom = older;
    });
    transcript(KIT_CLAUDE);
    expect((await cleared("crew", "join")).code).toBe(EXIT_OK);
    expect(sessionNamed(readRegistry(layout), KIT)?.clearedFrom).toEqual([
      ...older.slice(1),
      KIT_CLAUDE,
    ]);
  });
});

describe("Claude sessions launched at the root", () => {
  const atRoot = ({ base, root }: ClearSetup, id: string) =>
    cliAt(root, root, {
      CLAUDE_CODE_SESSION_ID: id,
      CLAUDE_CONFIG_DIR: join(base, "claude-config"),
      PATH: process.env.PATH,
    });

  it("identifies each session by its conversation, through /clear and crew check", async () => {
    const fixture = clearSetup();
    const { base, layout, transcript } = fixture;
    for (const [id, crew] of [
      [COORDINATOR, "game-coordinator"],
      [KIT_CLAUDE, KIT],
    ] as const) {
      // Each join reads the registry the one before wrote.
      // eslint-disable-next-line no-await-in-loop
      const joined = await atRoot(fixture, id)("crew", "join");
      expect(joined.json).toMatchObject({ crew, session: { conversation: id } });
    }
    // The directory names no crew: an unknown session there must give an address.
    expect((await atRoot(fixture, STRANGER)("crew", "join")).code).toBe(EXIT_REFUSED);

    transcript(KIT_CLAUDE, "root");
    const cleared = atRoot(fixture, CLEARED);
    expect((await cleared("crew", "join")).json).toMatchObject({
      cleared: { from: KIT_CLAUDE },
      crew: KIT,
    });
    expect(sessionNamed(readRegistry(layout), "game-coordinator")?.conversation).toBe(COORDINATOR);
    // The kit's Claude session finds its cleared transcript.
    const exists = async () =>
      (
        (await cleared("crew", "check", KIT)).json!.sessions as { exists: boolean; name: string }[]
      ).find(({ name }) => name === KIT)!.exists;
    expect(await exists()).toBe(true);
    // `/cd` moves the transcript to the checkout's project directory.
    const projects = join(base, "claude-config", "projects");
    mkdirSync(join(projects, "checkout"));
    renameSync(
      join(projects, "root", `${CLEARED}.jsonl`),
      join(projects, "checkout", `${CLEARED}.jsonl`),
    );
    expect(await exists()).toBe(true);
  });
});

describe("Codex child threads", () => {
  const CHILD = "01900000-0000-7000-8000-0000000000c1";
  const GRANDCHILD = "01900000-0000-7000-8000-0000000000c2";

  /** Write `thread`'s rollout under `day`, spawned by `parent`. */
  function rollout(home: string, day: string, thread: string, parent: string) {
    const dir = join(home, "sessions", day);
    mkdirSync(dir, { recursive: true });
    const meta = {
      payload: {
        id: thread,
        parent_thread_id: parent,
        source: { subagent: { thread_spawn: { depth: 1, parent_thread_id: parent } } },
      },
      type: "session_meta",
    };
    writeFileSync(
      join(dir, `rollout-2024-06-09T22-35-18-${thread}.jsonl`),
      `${JSON.stringify(meta)}\n${JSON.stringify({ type: "turn_context" })}\n`,
    );
  }

  it("act as the session whose Codex conversation spawned them", async () => {
    const { base, layout, root } = setup();
    const home = join(base, "codex-home");
    rollout(home, "2024/06/09", CHILD, ART);
    rollout(home, "2024/06/10", GRANDCHILD, CHILD);
    const before = readRegistry(layout);
    for (const thread of [CHILD, GRANDCHILD]) {
      const child = cliAt(root, base, {
        CODEX_HOME: home,
        CODEX_THREAD_ID: thread,
        PATH: process.env.PATH,
      });
      // eslint-disable-next-line no-await-in-loop
      const joined = await child("crew", "join");
      expect(joined.code, joined.err).toBe(EXIT_OK);
      expect(joined.json).toMatchObject({
        crew: `${GAME}/art`,
        joined: false,
        session: { conversation: ART, name: "archie-art" },
      });
      // eslint-disable-next-line no-await-in-loop
      expect((await child("crew", "join", KIT)).err).toBe(
        `{"error":"session-in-crew","reason":"${GAME}/art"}\n`,
      );
    }
    expect(readRegistry(layout)).toEqual(before);
    const orphan = cliAt(root, base, {
      CODEX_HOME: join(base, "elsewhere"),
      CODEX_THREAD_ID: CHILD,
      PATH: process.env.PATH,
    });
    expect((await orphan("crew", "join")).err).toBe('{"error":"caller-unbound"}\n');
  });
});
