import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { runningClient, writeTranscript } from "../../adapters/claude/testFixture.ts";
import { lastAct, recordAct } from "../../adapters/shared/kitAct.ts";
import { connectionPath, sessionWakeFiles, wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { sessionNamed } from "../../registry/sessions.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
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
import { CALLER_UNBOUND, cliAt, refusalLine, textAt } from "../../testCli.ts";
import { sessionCheck } from "../sessionCheck.ts";
import { WORK_INSTRUCTIONS } from "../workInstructions.ts";

const KIT = "art-kit";
const KIT_CLAUDE = "00000000-0000-4000-8000-0000000000c7";
const KIT_CODEX = "00000000-0000-4000-8000-0000000000d7";
const TECH_ADDRESS = "archies-dog-walks/tech";
const CHIBI = "chibis-way-home/tech";
const STRANGER = "00000000-0000-4000-8000-0000000000e9";
const FRESH_CODEX = "00000000-0000-4000-8000-0000000000ea";
const CLEARED = "00000000-0000-4000-8000-0000000000f1";
const CLEARED_AGAIN = "00000000-0000-4000-8000-0000000000f2";

/**
 * The store fixture plus the kit role's sessions: art-kit on Claude, then art-kit-codex on Codex.
 */
function setup() {
  const fixture = storeFixture((sessions) => {
    sessions.push(
      { conversation: KIT_CLAUDE, address: KIT },
      { conversation: KIT_CODEX, address: KIT, harness: "codex" },
    );
  });
  for (const { path } of Object.values(fixture.layout.config.projects)) {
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

describe("session join", () => {
  it("ends the stop that `session stop` recorded for a Codex session", async () => {
    const { codex, layout } = setup();
    const launchDir = join(layout.varDir, "launch");
    const session = { conversation: KIT_CODEX, harness: "codex" } as const;
    recordAct(launchDir, session, "stopped");
    expect((await codex(KIT_CODEX)("session", "join")).code).toBe(EXIT_OK);
    expect(lastAct(launchDir, session)?.act).toBe("started");
  });

  it("registers no session while Git does not ignore the state", async () => {
    const { layout, root, stranger } = setup();
    writeFileSync(join(root, ".gitignore"), "");
    const before = readRegistry(layout);
    expect(await stranger("session", "join", KIT)).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("state-not-ignored"),
    });
    expect(readRegistry(layout)).toEqual(before);
  });

  it("resumes a member, records its start and prints counts, items and the next command", async () => {
    const { coordinator, kit, read, root } = setup();
    await kit("question", "open", "--title", "Ship it?");
    await coordinator("msg", "send", "--to", KIT, "--body", "Hello.");
    // An agent that knows nothing of the kit learns the command and its files from the join.
    const rules = join(root, "docs", "roles", `${KIT}.md`);
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(rules, "Be kind.\n");
    const first = await kit("session", "join");
    expect(first.code, first.err).toBe(EXIT_OK);
    const { instructions } = first.json as { instructions: string };
    expect(instructions).toContain(` --workspace ${root} COMMAND\``);
    expect(instructions).toContain(`\n  ${rules}\n`);
    expect(first.json).toEqual({
      workspace: root,
      counts: { messages: 1, questions: 1 },
      address: KIT,
      instructions: expect.stringContaining(WORK_INSTRUCTIONS),
      items: [],
      joined: false,
      lost: [],
      next: "msg list",
      schema: 2,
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
      address: KIT,
      session: KIT,
      version: expect.any(String),
    });
    const second = await kit("session", "join", KIT);
    expect(second.code, second.err).toBe(EXIT_OK);
    expect(starts()).toHaveLength(2);
  });

  it("joins a Pi Roam session whose server does not answer, with a warning", async () => {
    const { base, root } = setup();
    const env = { PATH: process.env.PATH, PI_ROAM_SESSION_ID: STRANGER };
    writeFileSync(join(base, "pi-roam"), "#!/bin/sh\necho refused >&2; exit 2\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${base}:${process.env.PATH}`);
    onTestFinished(() => void vi.unstubAllEnvs());
    const { code, err, json } = await cliAt(root, base, env)("session", "join", KIT);
    expect([code, err]).toEqual([EXIT_OK, ""]);
    expect(json).toMatchObject({
      joined: true,
      session: { harness: "pi-roam" },
      warning: expect.stringMatching(
        /^The session may get no wakes: .*pi-roam paths failed: refused/u,
      ),
    });
    // With a configured model it also says that the Session defaults were not set.
    const path = join(root, "coordination-kit.json");
    const config = JSON.parse(readFileSync(path, "utf8")) as object;
    const launch = { harnesses: { "pi-roam": { model: "faux-1" } } };
    writeFileSync(path, JSON.stringify({ ...config, launch }));
    const again = await cliAt(root, base, { ...env, HOME: base })("session", "join");
    expect(again.code).toBe(EXIT_OK);
    expect(again.json!.warning).toMatch(
      /no wakes: .* Session defaults of \S+ not set: .*: refused/u,
    );
    const other = { CLAUDE_CODE_SESSION_ID: KIT_CLAUDE, PATH: process.env.PATH };
    expect((await cliAt(root, base, other)("session", "join")).json).not.toHaveProperty("warning");
  });

  it("counts only the messages the joining session would take", async () => {
    const { codex, coordinator, layout } = setup();
    await coordinator("msg", "send", "--to", KIT, "--body", "Hello.");
    // The lead runs, so the role's message is not the second session's.
    await runningClient(layout, KIT);
    expect((await codex(KIT_CODEX)("session", "join")).json).toMatchObject({
      counts: { messages: 0 },
      next: null,
    });
  });

  it("prints the session's items and those taken from it since its start, once", async () => {
    const { append, kit, layout } = setup();
    const taken = (id: string, session: string, conversation: string) => ({
      key: `work.taken:${id}:${session}`,
      kind: "work.taken",
      payload: { conversation, harness: "claude", id, repository: KIT, session },
    });
    append({ conversation: KIT_CLAUDE, address: KIT }, [
      taken("ak-0001", KIT, KIT_CLAUDE),
      taken("ak-0001", "art-kit-codex", KIT_CODEX),
      taken("ak-0002", KIT, KIT_CLAUDE),
    ]);
    expect((await kit("session", "join")).json).toMatchObject({
      items: [`${KIT}:ak-0002`],
      lost: [{ item: `${KIT}:ak-0001`, session: "art-kit-codex" }],
      next: `work show ${KIT}:ak-0002`,
    });
    expect((await kit("session", "join")).json).toMatchObject({ lost: [] });
    expect(await sessionCheck({}, layout, readRegistry(layout), [KIT])).toMatchObject({
      sessions: [
        { items: [`${KIT}:ak-0002`], lost: [], name: KIT },
        { items: [`${KIT}:ak-0001`], lost: [], name: "art-kit-codex" },
      ],
    });
  });

  it("adds a session named after its harness beside another; the longest-joined is the lead", async () => {
    const { codex, layout, stranger } = setup();
    const before = readRegistry(layout);
    const first = await stranger("session", "join", CHIBI);
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({
      address: CHIBI,
      joined: true,
      session: { conversation: STRANGER, harness: "claude", lead: true, name: "chibi-tech" },
    });
    const second = await codex(FRESH_CODEX)("session", "join", CHIBI);
    expect(second.json).toMatchObject({
      joined: true,
      session: { harness: "codex", lead: false, name: "chibi-tech-codex" },
    });
    expect(readRegistry(layout)).toMatchObject({
      revision: before.revision + 2,
      sessions: [
        ...before.sessions,
        { conversation: STRANGER, address: CHIBI, harness: "claude", name: "chibi-tech" },
        { conversation: FRESH_CODEX, address: CHIBI, harness: "codex", name: "chibi-tech-codex" },
      ],
    });
    expect((await stranger("session", "join")).json).toMatchObject({ joined: false });
    expect((await stranger("session", "join", "chibis-way-home/art")).err).toBe(
      `{"error":"session-in-role","reason":"${CHIBI}"}\n`,
    );
  });

  it("refuses a name that a session of another role has", async () => {
    const { codex, layout, stranger } = setup();
    const taken = { address: "game-coordinator", harness: "pi", name: "chibi-tech-codex" } as const;
    registerSessions(layout, [{ ...taken, conversation: FRESH_CODEX }]);
    await stranger("session", "join", CHIBI);
    expect((await codex(FRESH_CODEX)("session", "join", CHIBI)).err).toBe(
      '{"error":"session-name-taken","reason":"chibi-tech-codex"}\n',
    );
  });

  it("joins beside a session that joined since the registry was read", async () => {
    const { layout } = setup();
    const env = { CLAUDE_CODE_SESSION_ID: STRANGER, PATH: process.env.PATH };
    // The other session joins once this one has read the registry, before it writes its own entry.
    let raced = false;
    const context = {
      env,
      layout,
      get clock() {
        if (!raced) {
          raced = true;
          updateRegistry(TEST_CLOCK, layout, null, ({ sessions }) => {
            sessions.push({
              conversation: FRESH_CODEX,
              address: CHIBI,
              harness: "codex",
              joinedAt: TEST_CLOCK().toISOString(),
              name: "chibi-tech",
            });
          });
        }
        return TEST_CLOCK;
      },
    };
    const joined = await storeJoin(context, {
      address: CHIBI,
      version: "0.0.0",
    });
    expect(joined).toMatchObject({
      joined: true,
      session: { lead: false, name: "chibi-tech-claude" },
    });
    expect(readRegistry(layout).sessions.slice(-2)).toMatchObject([
      { conversation: FRESH_CODEX, name: "chibi-tech" },
      { conversation: STRANGER, name: "chibi-tech-claude" },
    ]);
  });

  it("names the unconfigured role after a single-role project gains roles", async () => {
    const { kit, layout, operator, root } = setup();
    const configPath = join(root, "coordination-kit.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      projects: Record<string, Record<string, unknown>>;
    };
    config.projects[KIT] = {
      ...config.projects[KIT],
      defaultRole: "coordinator",
      roles: ["coordinator", "review"],
    };
    writeFileSync(configPath, `${JSON.stringify(config)}\n`);
    const refusal = `{"error":"registry-role-unconfigured","reason":"${KIT}"}\n`;
    expect(await kit("session", "join", `${KIT}/coordinator`)).toMatchObject({
      code: EXIT_REFUSED,
      err: refusal,
    });
    expect(await operator("session", "list")).toMatchObject({ code: EXIT_REFUSED, err: refusal });
    const registry = JSON.parse(readFileSync(layout.registryFile, "utf8")) as {
      sessions: { address: string }[];
    };
    for (const session of registry.sessions.filter(({ address }) => address === KIT)) {
      session.address = `${KIT}/coordinator`;
    }
    writeFileSync(layout.registryFile, `${JSON.stringify(registry)}\n`);
    const joined = await kit("session", "join", `${KIT}/coordinator`);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({ address: `${KIT}/coordinator`, joined: false });
  });

  it("refuses a plain shell, an unknown caller and a wrong target", async () => {
    const { base, kit, layout, operator, root, stranger } = setup();
    const before = readRegistry(layout);
    expect((await operator("session", "join", KIT)).err).toBe(refusalLine("session-required"));
    expect((await stranger("session", "join")).err).toBe(CALLER_UNBOUND);
    expect((await stranger("session", "join", "unknown-project")).err).toBe(
      '{"error":"address-unknown","reason":"there is no project unknown-project; session list prints the addresses"}\n',
    );
    expect((await stranger("session", "join", `${KIT}/tech`)).err).toBe(
      `{"error":"address-unknown","reason":"project ${KIT} has a single role; address it as ${KIT}"}\n`,
    );
    expect((await kit("session", "join", TECH_ADDRESS)).err).toBe(
      `{"error":"session-in-role","reason":"${KIT}"}\n`,
    );
    expect((await stranger("session", "join", "Bad Project")).code).toBe(EXIT_USAGE);
    expect((await stranger("session", "join", KIT, TECH_ADDRESS)).code).toBe(EXIT_USAGE);
    const hooked = ["session", "join", KIT, "--vibe-hook", "--harness", "codex"];
    expect((await stranger(...hooked, "--conversation", TECH_CODEX)).code).toBe(EXIT_USAGE);
    const both = cliAt(root, base, {
      CLAUDE_CODE_SESSION_ID: KIT_CLAUDE,
      CODEX_THREAD_ID: TECH_CODEX,
    });
    expect((await both("session", "join")).err).toBe(refusalLine("caller-ambiguous"));
    expect(readRegistry(layout)).toEqual(before);
  });
});

describe("session join for another session", () => {
  const record = (...extra: string[]) => [
    "session",
    "join",
    CHIBI,
    "--harness",
    "codex",
    "--conversation",
    FRESH_CODEX,
    ...extra,
  ];

  it("adds or resumes the session and records its start, as the operator or the root project", async () => {
    const { coordinator, layout, operator, read } = setup();
    const added = await operator(...record());
    expect(added.code, added.err).toBe(EXIT_OK);
    expect(added.json).toMatchObject({
      address: CHIBI,
      items: [],
      joined: true,
      lost: [],
      session: { conversation: FRESH_CODEX, harness: "codex", lead: true, name: "chibi-tech" },
    });
    expect(added.json).not.toHaveProperty("instructions");
    expect(sessionNamed(readRegistry(layout), "chibi-tech")).toMatchObject({ address: CHIBI });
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

  it("refuses another project's session, an unknown harness, a bad ID and a session of another role", async () => {
    const { layout, operator, tech } = setup();
    const before = readRegistry(layout);
    expect((await tech(...record())).err).toBe(
      '{"error":"caller-unauthorized","reason":"run as the operator or a session of game-coordinator"}\n',
    );
    const bad = ["session", "join", CHIBI, "--harness", "gemini", "--conversation", FRESH_CODEX];
    // A malformed harness or conversation ID is a usage error naming the option and its form.
    expect(await operator(...bad)).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        "coordination-kit: --harness must be claude, codex, pi, pi-roam, vibe\n",
      ),
    });
    expect(
      await operator("session", "join", CHIBI, "--harness", "codex", "--conversation", "bad"),
    ).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining(
        "coordination-kit: --conversation must be a conversation ID, a lowercase UUID\n",
      ),
    });
    expect((await operator("session", "join", CHIBI, "--harness", "codex")).code).toBe(EXIT_USAGE);
    expect(
      (await operator("session", "join", CHIBI, "--harness", "codex", "--conversation", ART)).err,
    ).toBe(`{"error":"session-in-role","reason":"${GAME}/art"}\n`);
    expect(readRegistry(layout)).toEqual(before);
  });
});

describe("session remove", () => {
  it("removes the session and its wake files, and the next session leads", async () => {
    const { claude, kit, layout } = setup();
    const files = sessionWakeFiles(layout, KIT);
    expect(files).toEqual([
      connectionPath(layout, KIT),
      wakeFilePath(layout, KIT),
      wakeFilePath(layout, KIT).replace(/\.json$/u, ".lock"),
    ]);
    for (const path of files) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "{}\n");
    }
    expect(await kit("session", "remove")).toMatchObject({
      code: EXIT_OK,
      json: { address: KIT, harness: "claude", lead: "art-kit-codex", schema: 2, session: KIT },
    });
    expect(sessionNamed(readRegistry(layout), KIT)).toBeUndefined();
    expect(files.filter((path) => existsSync(path))).toEqual([]);
    expect((await kit("session", "join")).err).toBe(CALLER_UNBOUND);
    // Joining again takes the freed name behind the new lead.
    expect((await claude(KIT_CLAUDE)("session", "join", KIT)).json).toMatchObject({
      joined: true,
      session: { lead: false, name: KIT },
    });
  });

  it("returns what the session had taken and wakes the role for it", async () => {
    const { kit, operator, read } = setup();
    const sent = await operator("msg", "send", "--to", KIT, "--body", "Review.");
    const { id } = (sent.json as { message: { id: string } }).message;
    expect((await kit("msg", "list")).json).toMatchObject({
      messages: [{ id, takenBy: KIT }],
    });
    const wakes = () =>
      read((store) => store.events({ kinds: ["wake.claimed", "wake.refused"] }).length);
    const before = wakes();
    await operator("session", "remove", KIT, "--harness", "claude");
    expect(read((store) => messageStatus(store, id))).toMatchObject({
      state: "sent",
      takenBy: null,
    });
    expect(wakes()).toBe(before + 1);
  });

  it("finishes a removal that stopped after recording it", async () => {
    const { append, layout, operator, read } = setup();
    const { joinedAt } = sessionNamed(readRegistry(layout), KIT)!;
    append({ conversation: null, address: null }, [
      {
        key: `session.left:${KIT}:${joinedAt}`,
        kind: "session.left",
        payload: { address: KIT, lead: "art-kit-codex", session: KIT },
      },
    ]);
    const removed = await operator("session", "remove", KIT, "--harness", "claude");
    expect(removed.json).toMatchObject({ session: KIT });
    expect(sessionNamed(readRegistry(layout), KIT)).toBeUndefined();
    expect(read((store) => store.events({ kinds: ["session.left"] }).length)).toBe(1);
  });

  it("removes sessions from the registry as it is when concurrent removals write it", async () => {
    const { layout, operator } = setup();
    const results = await Promise.all([
      operator("session", "remove", KIT, "--harness", "claude"),
      operator("session", "remove", KIT, "--harness", "claude"),
      operator("session", "remove", KIT, "--harness", "codex"),
    ]);
    expect(results.map(({ code, err }) => [code, err])).toEqual([
      [EXIT_OK, ""],
      [EXIT_OK, ""],
      [EXIT_OK, ""],
    ]);
    const names = readRegistry(layout).sessions.map(({ name }) => name);
    expect(names).not.toContain(KIT);
    expect(names).not.toContain("art-kit-codex");
  });

  it("refuses to remove another session known to run, not one only assumed to run", async () => {
    const { base, kit, layout, operator, root } = setup();
    await runningClient(layout, KIT);
    expect((await operator("session", "remove", KIT, "--harness", "claude")).err).toBe(
      '{"error":"session-running","reason":"art-kit (claude) runs; stop it first with ' +
        'session stop art-kit --harness claude"}\n',
    );
    expect((await kit("session", "remove")).code).toBe(EXIT_OK);
    // TECH has a conversation and no connection to the wake service: it is assumed to run, and can be removed.
    const config = join(base, "claude");
    writeTranscript(join(config, "projects", "fixture"), TECH);
    const assumed = cliAt(root, base, { CLAUDE_CONFIG_DIR: config, PATH: process.env.PATH });
    expect((await assumed("session", "remove", TECH_ADDRESS)).code).toBe(EXIT_OK);
  });

  it("lets the operator or the root project remove another session", async () => {
    const { coordinator, layout, operator, tech } = setup();
    expect((await operator("session", "remove")).err).toMatch(
      /"session-required","reason":"name the session.*session remove ADDRESS --harness HARNESS"/u,
    );
    expect((await tech("session", "remove", KIT, "--harness", "codex")).err).toBe(
      '{"error":"caller-unauthorized","reason":"run as the operator or a session of game-coordinator"}\n',
    );
    // Only a role with several sessions needs the harness.
    expect((await operator("session", "remove", KIT)).err).toBe(
      '{"error":"harness-required","reason":"art-kit has sessions on claude, codex: name one with --harness"}\n',
    );
    expect((await operator("session", "remove", "--harness", "codex")).code).toBe(EXIT_USAGE);
    expect((await operator("session", "remove", KIT, "--harness", "codex")).json).toEqual({
      workspace: expect.any(String) as unknown,
      address: KIT,
      harness: "codex",
      lead: KIT,
      schema: 2,
      session: "art-kit-codex",
    });
    expect((await coordinator("session", "remove", KIT)).json).toMatchObject({ lead: null });
    expect(readRegistry(layout).sessions.filter(({ address }) => address === KIT)).toEqual([]);
    expect((await operator("session", "remove", KIT)).err).toBe(
      '{"error":"session-missing","reason":"art-kit has no session"}\n',
    );
  });
});

describe("msg send --harness", () => {
  it("sends to the role's session on the harness, whichever leads", async () => {
    const { codex, kit, operator } = setup();
    const send = (...to: string[]) => operator("msg", "send", ...to, "--body", "Hello.");
    expect((await send("--to", KIT, "--harness", "codex")).json).toMatchObject({
      message: { session: "art-kit-codex", to: KIT },
    });
    expect((await kit("msg", "list")).json).toMatchObject({ messages: [] });
    expect((await codex(KIT_CODEX)("msg", "list")).json).toMatchObject({
      messages: [{ body: "Hello." }],
    });
    // PROJECT is its default role.
    expect((await send("--to", GAME, "--harness", "claude")).json).toMatchObject({
      message: { session: "archie-tech", to: TECH_ADDRESS },
    });
    expect(await send("--to", KIT, "--harness", "vibe")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"session-missing","reason":"art-kit has no vibe session"}\n',
    });
    for (const wrong of [
      ["--harness", "codex"],
      ["--to", `${KIT}:ak-0001`, "--harness", "codex"],
      ["--to", KIT, "--harness", "emacs"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await send(...wrong)).code).toBe(EXIT_USAGE);
    }
  });
});

describe("one session per harness", () => {
  it("gives a new conversation the place of a stopped session, with what it had", async () => {
    const { claude, kit, layout, operator } = setup();
    await operator("msg", "send", "--to", KIT, "--body", "Taken.");
    await operator("msg", "send", "--to", KIT, "--harness", "claude", "--body", "For you.");
    await kit("msg", "list");
    await kit("question", "open", "--title", "Ship it?");
    const before = readRegistry(layout).sessions.map(({ name }) => name);
    const next = claude(STRANGER);
    expect((await next("session", "join", KIT)).json).toMatchObject({
      counts: { messages: 2, questions: 1 },
      joined: true,
      replaced: { from: KIT_CLAUDE },
      session: { conversation: STRANGER, lead: true, name: KIT },
    });
    expect(readRegistry(layout).sessions.map(({ name }) => name)).toEqual(before);
    expect((await next("msg", "list")).json).toMatchObject({
      messages: [{ body: "Taken." }, { body: "For you." }],
    });
    expect((await kit("msg", "list")).err).toBe(CALLER_UNBOUND);
  });

  it("refuses a second session while the first runs", async () => {
    const { layout, stranger } = setup();
    await runningClient(layout, KIT);
    const before = readRegistry(layout);
    expect((await stranger("session", "join", KIT)).err).toMatch(
      /"session-running","reason":"art-kit \(claude\) is the session of the role, /u,
    );
    expect(readRegistry(layout)).toEqual(before);
  });
});

describe("session lead", () => {
  const leads = (layout: ReturnType<typeof setup>["layout"], address: string) =>
    readRegistry(layout)
      .sessions.filter((session) => session.address === address)
      .map(({ name }) => name);

  it("moves the lead to a harness and offers its session the role's untaken messages", async () => {
    const { codex, kit, layout, operator, tech } = setup();
    await operator("msg", "send", "--to", KIT, "--body", "Taken.");
    await kit("msg", "list");
    const sent = await operator("msg", "send", "--to", KIT, "--body", "Waiting.");
    const { id } = (sent.json as { message: { id: string } }).message;
    expect(await tech("session", "lead", KIT, "--harness", "codex")).toMatchObject({
      code: EXIT_OK,
      json: {
        leads: [
          {
            address: KIT,
            harness: "codex",
            lead: "art-kit-codex",
            previous: KIT,
            previousHarness: "claude",
          },
        ],
        schema: 2,
      },
    });
    expect(leads(layout, KIT)).toEqual(["art-kit-codex", KIT]);
    expect((await codex(KIT_CODEX)("msg", "list")).json).toMatchObject({
      messages: [{ id, takenBy: "art-kit-codex" }],
      others: [{ takenBy: KIT }],
    });
  });

  it("wakes the new lead for the messages that wait", async () => {
    const { operator, read } = setup();
    await operator("msg", "send", "--to", KIT, "--body", "Waiting.");
    const wakes = () =>
      read((store) => store.events({ kinds: ["wake.claimed", "wake.refused"] }).length);
    const before = wakes();
    await operator("session", "lead", KIT, "--harness", "codex");
    expect(wakes()).toBe(before + 1);
  });

  it("moves the lead in each role named and repeats without a write", async () => {
    const { base, layout, root } = setup();
    const operator = textAt(root, base, { PATH: process.env.PATH });
    const lead = () => operator("session", "lead", KIT, `${GAME}/art`, "--harness", "codex");
    expect(await lead()).toBe(
      "art-kit (codex) now leads the role instead of art-kit (claude)\n" +
        "If art-kit (claude) runs, it keeps running; to stop it: session stop art-kit --harness claude\n" +
        "archies-dog-walks/art (codex) already leads the role\n",
    );
    const { revision } = readRegistry(layout);
    expect(await lead()).toContain("art-kit (codex) already leads the role\n");
    expect(readRegistry(layout).revision).toBe(revision);
  });

  it("changes no lead when one role has no session on the harness", async () => {
    const { layout, operator } = setup();
    const before = readRegistry(layout);
    expect(
      await operator("session", "lead", KIT, TECH_ADDRESS, "--harness", "codex"),
    ).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(
        `${TECH_ADDRESS} has no codex session; session start ${TECH_ADDRESS} --harness codex --lead `,
      ) as string,
    });
    expect(readRegistry(layout)).toEqual(before);
  });

  it.each([[[]], [[KIT]], [["--harness", "codex"]], [[KIT, "--harness", "emacs"]]])(
    "refuses the arguments %j as usage",
    async (args) => {
      expect((await setup().operator("session", "lead", ...args)).code).toBe(EXIT_USAGE);
    },
  );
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
  it.each([[["session", "join"]], [["session", "join", KIT]], [["msg", "list"]]])(
    "%j moves the cleared Claude session to the new conversation",
    async (argv) => {
      const { cleared, kit, layout, transcript } = clearSetup();
      transcript(KIT_CLAUDE);
      const first = await cleared(...argv);
      expect(first.code, first.err).toBe(EXIT_OK);
      if (argv[0] === "role") {
        expect(first.json).toMatchObject({
          cleared: { from: KIT_CLAUDE },
          address: KIT,
          joined: false,
          session: { conversation: CLEARED, name: KIT },
        });
      }
      expect(sessionNamed(readRegistry(layout), KIT)).toMatchObject({
        clearedFrom: [KIT_CLAUDE],
        conversation: CLEARED,
      });
      expect((await kit("session", "join")).err).toBe(CALLER_UNBOUND);
      const again = await cleared("session", "join");
      expect(again.code, again.err).toBe(EXIT_OK);
      expect(again.json).not.toHaveProperty("cleared");
    },
  );

  it("follows several clears without a command between them", async () => {
    const MIDDLE = "00000000-0000-4000-8000-0000000000d9";
    const { cleared, layout, transcript } = clearSetup();
    transcript([MIDDLE, KIT_CLAUDE]);
    const first = await cleared("session", "join");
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
    expect((await fixture.cleared("session", "join")).err).toBe(CALLER_UNBOUND);
    expect(readRegistry(fixture.layout)).toEqual(before);
  });

  it("records each proven /clear in order", async () => {
    const { base, claudeAt, cleared, layout, root, transcript } = clearSetup();
    const operator = cliAt(root, base, {
      CODEX_CONTROL_SOCKET: "/run/fixture/codex.sock",
      PATH: process.env.PATH,
    });
    const listed = async () => {
      const result = await operator("session", "list");
      expect(result.err).toBe("");
      const roles = result.json!.roles as {
        address: string;
        sessions: { clearedFrom: string[] }[];
      }[];
      return roles.find(({ address }) => address === KIT)!.sessions[0]!.clearedFrom;
    };
    expect(await listed()).toEqual([]);
    transcript(KIT_CLAUDE);
    expect((await cleared("session", "join")).code).toBe(EXIT_OK);
    transcript(CLEARED, "project-a", "clear", CLEARED_AGAIN);
    expect((await claudeAt(CLEARED_AGAIN)("msg", "list")).code).toBe(EXIT_OK);
    expect(await listed()).toEqual([KIT_CLAUDE, CLEARED]);
    expect(sessionNamed(readRegistry(layout), KIT)?.conversation).toBe(CLEARED_AGAIN);
  });
});

describe("Claude sessions launched at the root", () => {
  const atRoot = ({ base, root }: ClearSetup, id: string) =>
    cliAt(root, root, {
      CLAUDE_CODE_SESSION_ID: id,
      CLAUDE_CONFIG_DIR: join(base, "claude-config"),
      PATH: process.env.PATH,
    });

  it("identifies each session by its conversation, through /clear and a moved transcript", async () => {
    const fixture = clearSetup();
    const { base, layout, transcript } = fixture;
    for (const [id, address] of [
      [COORDINATOR, "game-coordinator"],
      [KIT_CLAUDE, KIT],
    ] as const) {
      // Each join reads the registry the one before wrote.
      // eslint-disable-next-line no-await-in-loop
      const joined = await atRoot(fixture, id)("session", "join");
      expect(joined.json).toMatchObject({ address, session: { conversation: id } });
    }
    // The directory names no role: an unknown session there must give an address.
    expect((await atRoot(fixture, STRANGER)("session", "join")).code).toBe(EXIT_REFUSED);

    transcript(KIT_CLAUDE, "root");
    const cleared = atRoot(fixture, CLEARED);
    expect((await cleared("session", "join")).json).toMatchObject({
      cleared: { from: KIT_CLAUDE },
      address: KIT,
    });
    expect(sessionNamed(readRegistry(layout), "game-coordinator")?.conversation).toBe(COORDINATOR);
    // The kit's Claude session finds its cleared transcript.
    const exists = async () =>
      (
        await sessionCheck(
          { CLAUDE_CONFIG_DIR: join(base, "claude-config") },
          layout,
          readRegistry(layout),
          [KIT],
        )
      ).sessions.find(({ name }) => name === KIT)!.exists;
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
      const joined = await child("session", "join");
      expect(joined.code, joined.err).toBe(EXIT_OK);
      expect(joined.json).toMatchObject({
        address: `${GAME}/art`,
        joined: false,
        session: { conversation: ART, name: "archie-art" },
      });
      // eslint-disable-next-line no-await-in-loop
      expect((await child("session", "join", KIT)).err).toBe(
        `{"error":"session-in-role","reason":"${GAME}/art"}\n`,
      );
    }
    expect(readRegistry(layout)).toEqual(before);
    const orphan = cliAt(root, base, {
      CODEX_HOME: join(base, "elsewhere"),
      CODEX_THREAD_ID: CHILD,
      PATH: process.env.PATH,
    });
    expect((await orphan("session", "join")).err).toBe(CALLER_UNBOUND);
  });
});
