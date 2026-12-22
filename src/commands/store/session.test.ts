import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { makeFixture, TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
import { storeHandoffWait, storeJoin } from "../../store/sessions/service.ts";
import {
  ART,
  COORDINATOR,
  GAME,
  GAMEPLAY,
  storeFixture,
  TECH,
  TECH_CODEX,
} from "../../store/testStore.ts";
import type { Actor } from "../../store/types.ts";

const KIT = "art-kit";
const KIT_CLAUDE = "00000000-0000-4000-8000-0000000000c7";
const KIT_CODEX = "00000000-0000-4000-8000-0000000000d7";
const TECH_ROLE = "archies-dog-walks/tech";
const STRANGER = "00000000-0000-4000-8000-0000000000e9";
const FRESH_CODEX = "00000000-0000-4000-8000-0000000000ea";
const CLEARED = "00000000-0000-4000-8000-0000000000f1";
const CLEARED_AGAIN = "00000000-0000-4000-8000-0000000000f2";

function cli(root: string, cwd: string, env: NodeJS.ProcessEnv) {
  return async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      { cwd, env, err: (text) => (err += text), out: (text) => (out += text) },
      ["--root", root, ...argv],
    );
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(out) as Record<string, unknown>;
    } catch {
      // Usage text is not JSON.
    }
    return { code, err, json, out };
  };
}

/** The store fixture plus a kit role with a conversation on each harness. */
function setup() {
  const fixture = storeFixture((roles) => {
    roles[KIT] = {
      conversations: { claude: KIT_CLAUDE, codex: KIT_CODEX },
      ownership: "active",
    };
  });
  // Every role works in its app's directory, where `role join` installs its skills.
  for (const { path } of Object.values(fixture.layout.config.apps)) {
    mkdirSync(resolve(fixture.root, path), { recursive: true });
  }
  const claude = (id: string) =>
    cli(fixture.root, fixture.base, { CLAUDE_CODE_SESSION_ID: id, PATH: process.env.PATH });
  const codex = (id: string) =>
    cli(fixture.root, fixture.base, { CODEX_THREAD_ID: id, PATH: process.env.PATH });
  return {
    ...fixture,
    claude,
    codex,
    coordinator: claude(COORDINATOR),
    gameplay: claude(GAMEPLAY),
    kit: claude(KIT_CLAUDE),
    kitTarget: codex(KIT_CODEX),
    operator: cli(fixture.root, fixture.base, { PATH: process.env.PATH }),
    stranger: claude(STRANGER),
    tech: claude(TECH),
    techTarget: codex(TECH_CODEX),
    /** Append raw events, as any writer of the journal would have recorded them. */
    append(actor: Actor, events: readonly { kind: string; key: string; payload: object }[]) {
      const store = Store.forLayout(TEST_CONTEXT, fixture.layout);
      try {
        for (const event of events) {
          store.append({ ...event, actor, payload: { ...event.payload } });
        }
      } finally {
        store.close();
      }
    },
  };
}

describe("role join", () => {
  it("records the session and prints binding and counts, repeatably", async () => {
    const { append, base, coordinator, kit, layout, root } = setup();
    append({ nativeId: KIT_CLAUDE, role: KIT }, [
      {
        key: "hold.set:k-1",
        kind: "hold.set",
        payload: { id: "k-1", reason: "Paused", role: KIT, scope: "role" },
      },
    ]);
    await kit("question", "open", "--title", "Ship it?");
    await coordinator("msg", "send", "--to", KIT, "--body", "Hello.");
    // Every role works in its app's directory, which is where its skills land.
    const app = join(base, "art-kit");
    mkdirSync(app, { recursive: true });
    // A shared workspace has no managed standalone section to refresh.
    const managed = [
      "<!-- BEGIN coordination-kit: standalone -->",
      "Old section.",
      "<!-- END coordination-kit: standalone -->",
      "",
    ].join("\n");
    writeFileSync(join(root, "AGENTS.md"), managed);
    const first = await kit("role", "join");
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({ instructions: { action: "skipped" } });
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toBe(managed);
    expect(first.json).toMatchObject({
      bound: false,
      conversation: KIT_CLAUDE,
      counts: { holds: 1, inbox: 1, questions: 1 },
      handoffs: [],
      harness: "claude",
      registry: { ownership: "active", phase: null },
      role: KIT,
      schema: 1,
      session: { cwd: base, version: expect.any(String) },
      skillSync: { linked: true },
    });
    expect(existsSync(join(app, ".claude/skills/coordination-lifecycle/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, ".claude/skills"))).toBe(false);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const session = first.json!.session as { version: string };
      expect(store.events().at(-1)?.payload).toEqual({
        harness: "claude",
        nativeId: KIT_CLAUDE,
        role: KIT,
        version: session.version,
      });
    } finally {
      store.close();
    }
    const second = await kit("role", "join", KIT);
    expect(second.code, second.err).toBe(EXIT_OK);
    expect(second.json).not.toHaveProperty("skillSync");
    expect((second.json!.session as { seq: number }).seq).toBeGreaterThan(
      (first.json!.session as { seq: number }).seq,
    );
  });

  it("counts active app holds", async () => {
    const { append, tech } = setup();
    const actor = { nativeId: COORDINATOR, role: "game-coordinator" };
    const scope = `app:${GAME}`;
    append(actor, [
      {
        key: "hold.set:historical",
        kind: "hold.set",
        payload: { id: "historical", reason: "Earlier hold.", role: actor.role, scope },
      },
    ]);
    expect((await tech("role", "join")).json).toMatchObject({ counts: { holds: 1 } });
    append(actor, [
      { key: "hold.released:historical", kind: "hold.released", payload: { id: "historical" } },
    ]);
    expect((await tech("role", "join")).json).toMatchObject({ counts: { holds: 0 } });
  });

  it("refuses a wrong skill layout before writing the registry, the store or any skill", async () => {
    const { layout, stranger } = setup();
    const app = join(layout.root, "..", "chibis-way-home");
    mkdirSync(join(app, ".claude/skills/own-skill"), { recursive: true });
    const events = () => {
      const store = Store.forLayout(TEST_CONTEXT, layout);
      try {
        return store.events().length;
      } finally {
        store.close();
      }
    };
    const registry = readRegistry(layout);
    const recorded = events();
    const refused = await stranger("role", "join", "chibis-way-home/tech");
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(refused.err)).toEqual({
      error: "skills-layout-invalid",
      reason: ".claude/skills is a folder: replace .claude/skills with a link to ../.agents/skills",
    });
    expect(readRegistry(layout)).toEqual(registry);
    expect(events()).toBe(recorded);
    expect(existsSync(join(app, ".agents"))).toBe(false);
    expect(readdirSync(join(app, ".claude/skills"))).toEqual(["own-skill"]);
  });

  it("binds a configured role on the harness it first joins from", async () => {
    const { claude, codex, layout, stranger } = setup();
    const before = readRegistry(layout);
    // A role's skills land in its app's directory.
    const app = join(layout.root, "..", "chibis-way-home");
    mkdirSync(app, { recursive: true });
    const tech = await stranger("role", "join", "chibis-way-home/tech");
    expect(tech.code, tech.err).toBe(EXIT_OK);
    expect(tech.json).toMatchObject({
      bound: true,
      conversation: STRANGER,
      harness: "claude",
      registry: { revision: before.revision + 1 },
      role: "chibis-way-home/tech",
      skillSync: { linked: true },
    });
    expect(existsSync(join(app, ".claude/skills/coordination-session/SKILL.md"))).toBe(true);
    const art = await codex(FRESH_CODEX)("role", "join", "chibis-way-home/art");
    expect(art.json).toMatchObject({ bound: true, harness: "codex" });
    const roles = readRegistry(layout).roles;
    expect(roles["chibis-way-home/tech"]).toEqual({
      conversations: { claude: STRANGER },
      ownership: "active",
    });
    expect(roles["chibis-way-home/art"]).toMatchObject({
      conversations: { codex: FRESH_CODEX },
      harness: "codex",
    });
    expect((await stranger("role", "join")).json).toMatchObject({ bound: false });
    const other = claude("00000000-0000-4000-8000-0000000000eb");
    expect((await other("role", "join", "chibis-way-home/tech")).err).toBe(
      '{"error":"role-bound","reason":"take it over with role join --replace"}\n',
    );
    // A role bound on the other harness moves only through a handoff.
    const elsewhere = codex("00000000-0000-4000-8000-0000000000ec");
    expect((await elsewhere("role", "join", "chibis-way-home/tech")).err).toBe(
      '{"error":"role-bound","reason":"move it with handoff open"}\n',
    );
  });

  it("writes the first registry when a workspace has none", async () => {
    const { root } = makeFixture();
    const layout = loadLayout(root);
    const env = { CODEX_THREAD_ID: FRESH_CODEX, PATH: process.env.PATH };
    const joined = await cli(root, root, env)("role", "join", "game-coordinator");
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(readRegistry(layout)).toMatchObject({
      harness: "codex",
      host: { root: "." },
      revision: 1,
      roles: { "game-coordinator": { conversations: { codex: FRESH_CODEX } } },
    });
  });

  it("names the stale registry key after a single-role app gains roles", async () => {
    const { kit, layout, operator, root } = setup();
    const configPath = join(root, "coordination-kit.json");
    const config = JSON.parse(readFileSync(configPath, "utf8")) as {
      apps: Record<string, Record<string, unknown>>;
    };
    config.apps[KIT] = {
      ...config.apps[KIT],
      defaultRole: "coordinator",
      roles: ["coordinator", "review"],
    };
    writeFileSync(configPath, `${JSON.stringify(config)}\n`);
    expect(await kit("role", "join", `${KIT}/coordinator`)).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"registry-role-unconfigured","reason":"${KIT}"}\n`,
    });
    const listed = await operator("role", "list");
    expect(listed.code).toBe(EXIT_REFUSED);
    expect(listed.err).toBe(`{"error":"registry-role-unconfigured","reason":"${KIT}"}\n`);
    const registry = JSON.parse(readFileSync(layout.registryFile, "utf8")) as {
      roles: Record<string, unknown>;
    };
    registry.roles[`${KIT}/coordinator`] = registry.roles[KIT];
    delete registry.roles[KIT];
    writeFileSync(layout.registryFile, `${JSON.stringify(registry)}\n`);
    const joined = await kit("role", "join", `${KIT}/coordinator`);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({ role: `${KIT}/coordinator` });
  });

  it("numbers a new handoff past stored `ho-<n>` IDs", async () => {
    const { layout, operator } = setup();
    const actor = { nativeId: null, role: "coordination-kit/operator" };
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      store.append({
        actor,
        key: "handoff.opened:ho-9",
        kind: "handoff.opened",
        payload: {
          from: "claude",
          id: "ho-9",
          roles: [{ from: "claude", role: TECH_ROLE }],
          to: "codex",
        },
      });
      store.append({
        actor,
        key: "handoff.state:ho-9:cancelled",
        kind: "handoff.state",
        payload: { from: "preparing", id: "ho-9", state: "cancelled" },
      });
    } finally {
      store.close();
    }
    expect((await operator("handoff", "show", "ho-9")).json).toMatchObject({
      handoff: { id: "ho-9", state: "cancelled" },
    });
    expect((await operator("handoff", "open", "--harness", "codex", TECH_ROLE)).json).toMatchObject(
      { handoff: { id: "ho-10" } },
    );
  });

  it("refuses a plain shell, an unbound or held caller and a wrong target", async () => {
    const { base, gameplay, kit, layout, operator, root, stranger } = setup();
    const before = readRegistry(layout);
    expect((await operator("role", "join", KIT)).err).toBe('{"error":"session-required"}\n');
    expect((await stranger("role", "join")).err).toBe('{"error":"caller-unbound"}\n');
    const held = await gameplay("role", "join");
    expect(held.code).toBe(EXIT_REFUSED);
    expect(held.err).toBe('{"error":"session-held","reason":"phase held"}\n');
    expect((await stranger("role", "join", TECH_ROLE)).err).toBe(
      '{"error":"role-bound","reason":"take it over with role join --replace"}\n',
    );
    expect((await stranger("role", "join", GAME)).err).toBe(
      '{"error":"role-ambiguous","reason":"address one role as archies-dog-walks/ROLE or use --default-role"}\n',
    );
    expect((await stranger("role", "join", GAME, "--replace")).err).toBe(
      '{"error":"role-ambiguous","reason":"address one role as archies-dog-walks/ROLE or use --default-role"}\n',
    );
    // --default-role resolves the app to its default role, here a bound one.
    expect((await stranger("role", "join", GAME, "--default-role")).err).toBe(
      '{"error":"role-bound","reason":"take it over with role join --replace"}\n',
    );
    expect((await stranger("role", "join", TECH_ROLE, "--default-role")).code).toBe(EXIT_USAGE);
    expect((await stranger("role", "join", "--default-role")).code).toBe(EXIT_USAGE);
    expect((await stranger("role", "join", "--replace")).code).toBe(EXIT_USAGE);
    expect((await stranger("role", "join", "unknown-app")).err).toBe(
      '{"error":"role-unconfigured"}\n',
    );
    expect((await stranger("role", "join", `${KIT}/tech`)).err).toBe(
      '{"error":"role-unconfigured"}\n',
    );
    expect((await kit("role", "join", TECH_ROLE)).err).toBe('{"error":"caller-bound"}\n');
    expect((await stranger("role", "join", "Bad App")).code).toBe(EXIT_USAGE);
    expect((await stranger("role", "join", KIT, TECH_ROLE)).code).toBe(EXIT_USAGE);
    expect((await stranger("role", "join", "--role", KIT)).code).toBe(EXIT_USAGE);
    expect((await kit("role", "join", "--native-id", KIT_CLAUDE)).code).toBe(EXIT_USAGE);
    const both = cli(root, base, {
      CLAUDE_CODE_SESSION_ID: KIT_CLAUDE,
      CODEX_THREAD_ID: TECH_CODEX,
    });
    expect((await both("role", "join")).err).toBe('{"error":"caller-ambiguous"}\n');
    expect(readRegistry(layout)).toEqual(before);
  });
});

/** The session setup plus a Claude caller CLEARED whose config directory is in the fixture. */
function clearSetup() {
  const fixture = setup();
  const config = join(fixture.base, "claude-config");
  const env = { CLAUDE_CODE_SESSION_ID: CLEARED, CLAUDE_CONFIG_DIR: config };
  return {
    ...fixture,
    cleared: cli(fixture.root, fixture.base, { ...env, PATH: process.env.PATH }),
    env,
    /** A Claude caller `id` with the fixture's config directory. */
    claudeAt: (id: string) =>
      cli(fixture.root, fixture.base, {
        ...env,
        CLAUDE_CODE_SESSION_ID: id,
        PATH: process.env.PATH,
      }),
    /** Write the transcript of `session`, CLEARED by default, in `project`, derived from `from`. */
    transcript(from: string, project = "project-a", via = "clear", session = CLEARED) {
      const dir = join(config, "projects", project);
      mkdirSync(dir, { recursive: true });
      const header = {
        sessionId: session,
        sessions: [{ id: from, type: "claude_code_session", via }],
        type: "derived-from",
        v: 1,
      };
      writeFileSync(
        join(dir, `${session}.jsonl`),
        `${JSON.stringify(header)}\n${JSON.stringify({ type: "user" })}\n`,
      );
    },
  };
}

type ClearSetup = ReturnType<typeof clearSetup>;

describe("role join after /clear", () => {
  it.each([[], [KIT]])(
    "rebinds the cleared Claude role and names the rotation once %j",
    async (...address) => {
      const { cleared, kit, layout, transcript } = clearSetup();
      transcript(KIT_CLAUDE);
      const revision = readRegistry(layout).revision + 1;
      const started = await cleared("role", "join", ...address);
      expect(started.code, started.err).toBe(EXIT_OK);
      expect(started.json).toMatchObject({
        bound: true,
        conversation: CLEARED,
        harness: "claude",
        registry: { revision },
        role: KIT,
        rotation: { from: KIT_CLAUDE, revision },
      });
      expect(readRegistry(layout).roles[KIT]!.conversations).toEqual({
        claude: CLEARED,
        codex: KIT_CODEX,
      });
      expect((await kit("role", "join")).err).toBe('{"error":"caller-unbound"}\n');
      const again = await cleared("role", "join");
      expect(again.code, again.err).toBe(EXIT_OK);
      expect(again.json).not.toHaveProperty("rotation");
    },
  );

  it.each<{
    name: string;
    prepare: (setup: ClearSetup) => Promise<void> | void;
    args?: readonly string[];
    err: string;
  }>([
    { err: "caller-unbound", name: "a missing transcript", prepare: () => {} },
    {
      err: "caller-unbound",
      name: "a fork",
      prepare: ({ transcript }) => transcript(KIT_CLAUDE, "project-a", "fork"),
    },
    {
      err: "caller-unbound",
      name: "a predecessor that is not a current binding",
      prepare: ({ transcript }) => transcript(STRANGER),
    },
    {
      err: "caller-unbound",
      name: "two transcripts for the ID",
      prepare: ({ transcript }) => {
        transcript(KIT_CLAUDE);
        transcript(KIT_CLAUDE, "project-b");
      },
    },
    {
      args: [TECH_ROLE],
      err: "role-bound: take it over with role join --replace",
      name: "an address other than the cleared role",
      prepare: ({ transcript }) => transcript(KIT_CLAUDE),
    },
    {
      err: "session-held: phase held",
      name: "a held role",
      prepare: ({ transcript }) => transcript(GAMEPLAY),
    },
    {
      err: "caller-unbound",
      name: "a role in an open handoff",
      prepare: async ({ coordinator, transcript }) => {
        transcript(KIT_CLAUDE);
        await coordinator("handoff", "open", "--harness", "codex", KIT);
      },
    },
    {
      err: "caller-unbound",
      name: "a Codex-harness role with that Claude ID",
      prepare: ({ layout, transcript }) => {
        transcript(TECH);
        updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
          draft.roles[TECH_ROLE]!.harness = "codex";
        });
      },
    },
  ])("refuses $name and leaves the registry unchanged", async ({ args = [], err, prepare }) => {
    const fixture = clearSetup();
    await prepare(fixture);
    const before = readRegistry(fixture.layout);
    const refused = await fixture.cleared("role", "join", ...args);
    expect(refused.code).toBe(EXIT_REFUSED);
    const [error, reason] = err.split(": ");
    expect(JSON.parse(refused.err)).toEqual(reason === undefined ? { error } : { error, reason });
    expect(readRegistry(fixture.layout)).toEqual(before);
  });

  it("records each proven /clear in order and empties the chain on --replace", async () => {
    const { base, claude, claudeAt, cleared, layout, root, transcript } = clearSetup();
    const operator = cli(root, base, {
      CODEX_CONTROL_SOCKET: "/run/fixture/codex.sock",
      PATH: process.env.PATH,
    });
    const chain = () => readRegistry(layout).roles[KIT]!.clearedFrom;
    const listed = async () => {
      const result = await operator("role", "list", KIT);
      expect(result.err).toBe("");
      return (result.json as { roles: { clearedFrom: string[] }[] }).roles[0]!.clearedFrom;
    };
    expect(await listed()).toEqual([]);
    transcript(KIT_CLAUDE);
    expect((await cleared("role", "join")).code).toBe(EXIT_OK);
    expect(chain()).toEqual([KIT_CLAUDE]);
    transcript(CLEARED, "project-a", "clear", CLEARED_AGAIN);
    expect((await claudeAt(CLEARED_AGAIN)("role", "join", KIT)).code).toBe(EXIT_OK);
    expect(chain()).toEqual([KIT_CLAUDE, CLEARED]);
    expect(await listed()).toEqual([KIT_CLAUDE, CLEARED]);
    expect((await claude(STRANGER)("role", "join", KIT, "--replace")).code).toBe(EXIT_OK);
    expect(Object.hasOwn(readRegistry(layout).roles[KIT]!, "clearedFrom")).toBe(false);
    expect(await listed()).toEqual([]);
  });

  it("keeps the newest 16 predecessors", async () => {
    const { cleared, layout, transcript } = clearSetup();
    const older = Array.from(
      { length: 16 },
      (_, n) => `00000000-0000-4000-8000-${String(900 + n).padStart(12, "0")}`,
    );
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[KIT]!.clearedFrom = older;
    });
    transcript(KIT_CLAUDE);
    expect((await cleared("role", "join")).code).toBe(EXIT_OK);
    expect(readRegistry(layout).roles[KIT]!.clearedFrom).toEqual([...older.slice(1), KIT_CLAUDE]);
  });

  it("refuses registry-conflict when the registry changed after the read", async () => {
    const { env, layout, transcript } = clearSetup();
    transcript(KIT_CLAUDE);
    const { revision } = readRegistry(layout);
    // The join reads the registry before its first await and rebinds after it, so this write
    // lands between the read and the rebind.
    const started = storeJoin({ clock: TEST_CLOCK, env, layout }, { cwd: "/", version: "0.0.0" });
    updateRegistry(TEST_CLOCK, layout, revision, () => {});
    await expect(started).rejects.toMatchObject({ code: "registry-conflict" });
    expect(readRegistry(layout).roles[KIT]!.conversations.claude).toBe(KIT_CLAUDE);
  });
});

describe("handoff", () => {
  it("runs open, ready, send, target role join and complete", async () => {
    const { codex, coordinator, kit, layout, operator, tech, techTarget } = setup();
    const opened = await coordinator("handoff", "open", "--harness", "codex", KIT, TECH_ROLE);
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      duplicate: false,
      handoff: {
        from: "claude",
        id: "ho-1",
        scope: [TECH_ROLE, KIT],
        state: "preparing",
        to: "codex",
      },
      schema: 1,
    });
    expect((await kit("handoff", "ready")).json).toMatchObject({ duplicate: false });
    expect((await kit("handoff", "ready")).json).toMatchObject({ duplicate: true });
    expect((await coordinator("handoff", "send", "ho-1")).err).toBe(
      '{"error":"handoff-not-ready"}\n',
    );
    await tech("handoff", "ready");
    expect((await kit("role", "join")).json).toMatchObject({
      counts: { holds: 1 },
      handoffs: [{ id: "ho-1", readyAt: expect.any(String), state: "preparing", to: "codex" }],
    });
    expect((await coordinator("handoff", "send", "ho-1")).json).toMatchObject({
      handoff: { state: "sent" },
      released: [],
    });
    // A target session registers its conversation but starts no session before complete.
    const fresh = codex(FRESH_CODEX);
    expect((await fresh("role", "join", KIT)).json).toMatchObject({
      bound: true,
      conversation: FRESH_CODEX,
      handoff: { id: "ho-1", state: "sent" },
      harness: "codex",
      role: KIT,
    });
    expect((await fresh("role", "join", KIT)).json).toMatchObject({ bound: false });
    expect(readRegistry(layout).roles[KIT]!.conversations.codex).toBe(FRESH_CODEX);
    expect((await fresh("role", "join")).err).toBe('{"error":"caller-unbound"}\n');
    // A Codex ID left from before the handoff is no target until its session joins.
    expect((await operator("handoff", "complete", "ho-1")).err).toBe(
      '{"error":"handoff-target-unbound"}\n',
    );
    expect((await techTarget("role", "join", TECH_ROLE)).json).toMatchObject({ bound: true });
    const completed = await operator("handoff", "complete", "ho-1");
    expect(completed.code, completed.err).toBe(EXIT_OK);
    expect(completed.json).toMatchObject({
      handoff: { state: "completed" },
      registry: { revision: readRegistry(layout).revision },
      released: [TECH_ROLE, KIT],
      started: [
        { conversation: TECH_CODEX, role: TECH_ROLE },
        { conversation: FRESH_CODEX, role: KIT },
      ],
      wakes: [{ role: TECH_ROLE }, { role: KIT }],
    });
    expect((await operator("handoff", "complete", "ho-1")).json).toMatchObject({
      duplicate: true,
    });
    // Complete fences out the source sessions and admits the targets.
    expect((await kit("role", "join")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await fresh("role", "join")).json).toMatchObject({ harness: "codex", role: KIT });
    expect((await techTarget("role", "join")).json).toMatchObject({ conversation: TECH_CODEX });
    const shown = await operator("handoff", "show", "ho-1");
    expect(await operator("handoff", "show", "ho-1")).toEqual(shown);
    expect(shown.json).toMatchObject({
      handoff: {
        roles: [
          { readyAt: expect.any(String), role: TECH_ROLE },
          { readyAt: expect.any(String), role: KIT },
        ],
        state: "completed",
      },
      holds: [
        { id: "handoff-ho-1-art-kit", role: KIT, state: "released" },
        { id: "handoff-ho-1-archies-dog-walks-tech", role: TECH_ROLE, state: "released" },
      ],
    });
    expect((await operator("handoff", "show")).json).toMatchObject({ handoff: { id: "ho-1" } });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const actors = store
        .events()
        .filter((event) => event.kind === "handoff.state")
        .map((event) => event.actor.role);
      expect(actors).toEqual(["game-coordinator", "coordination-kit/operator"]);
    } finally {
      store.close();
    }
  });

  it("refuses complete until every role has a target conversation", async () => {
    const { codex, coordinator, operator } = setup();
    await operator("handoff", "open", "--harness", "codex", "game-coordinator");
    await coordinator("handoff", "ready");
    await operator("handoff", "send", "ho-1");
    expect((await operator("handoff", "complete", "ho-1")).err).toBe(
      '{"error":"handoff-target-unbound"}\n',
    );
    expect((await codex(FRESH_CODEX)("role", "join", "game-coordinator")).code).toBe(EXIT_OK);
    expect((await operator("handoff", "complete", "ho-1")).code).toBe(EXIT_OK);
  });

  it("preserves handoff participation, conflicts and order", async () => {
    const { coordinator, kit, operator, tech } = setup();
    expect((await coordinator("handoff", "open", "--harness", "claude", KIT)).err).toBe(
      '{"error":"already-on-target"}\n',
    );
    expect((await coordinator("handoff", "open", "--harness", "codex", "nobody")).err).toBe(
      '{"error":"role-unregistered"}\n',
    );
    expect(
      (await coordinator("handoff", "open", "--harness", "codex", "chibis-way-home")).err,
    ).toBe('{"error":"role-unregistered"}\n');
    for (const args of [
      [],
      [KIT],
      ["codex", KIT],
      ["--harness", "other", KIT],
      ["--harness", "codex", "chibis-way-home/*"],
      ["--harness", "codex", "Bad App"],
      ["--harness", "codex", KIT, "--to", "codex"],
      ["--harness", "codex", "--role", KIT],
      ["--harness", "codex", "--harness", "claude", KIT],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await coordinator("handoff", "open", ...args)).code, args.join(" ")).toBe(EXIT_USAGE);
    }
    await coordinator("handoff", "open", "--harness", "codex", KIT);
    expect((await coordinator("handoff", "open", "--harness", "codex", KIT, TECH_ROLE)).err).toBe(
      '{"error":"handoff-conflict"}\n',
    );
    expect((await tech("handoff", "ready")).err).toBe('{"error":"not-in-handoff"}\n');
    expect((await kit("handoff", "ready", TECH_ROLE)).err).toBe('{"error":"not-in-handoff"}\n');
    expect((await operator("handoff", "ready")).err).toBe('{"error":"session-required"}\n');
    expect((await operator("handoff", "ready", "chibis-way-home/tech")).err).toBe(
      '{"error":"role-unregistered"}\n',
    );
    expect((await operator("handoff", "ready", "Bad App")).code).toBe(EXIT_USAGE);
    expect((await operator("handoff", "ready", KIT, TECH_ROLE)).code).toBe(EXIT_USAGE);
    expect((await kit("handoff", "send", "ho-1")).err).toBe('{"error":"handoff-not-ready"}\n');
    expect((await coordinator("handoff", "complete", "ho-1")).err).toBe(
      '{"error":"invalid-transition"}\n',
    );
    expect((await coordinator("handoff", "send")).code).toBe(EXIT_USAGE);
    expect((await operator("handoff", "show", "h-9")).err).toBe('{"error":"handoff-missing"}\n');
  });

  it("cancels from an open state, restores the source harness and releases the holds", async () => {
    const { coordinator, kit, layout, operator, tech } = setup();
    await operator("handoff", "open", "--harness", "codex");
    await kit("handoff", "ready");
    expect((await operator("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [{ id: "handoff-ho-1-art-kit", role: KIT }],
    });
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[KIT]!.harness = "codex";
    });
    const cancelled = await operator("handoff", "cancel", "ho-1");
    expect(cancelled.json).toMatchObject({ handoff: { state: "cancelled" }, released: [KIT] });
    expect(readRegistry(layout).roles[KIT]).not.toHaveProperty("harness");
    expect((await operator("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [],
    });
    expect((await tech("handoff", "ready")).err).toBe('{"error":"not-in-handoff"}\n');
    expect((await coordinator("handoff", "send", "ho-1")).err).toBe(
      '{"error":"invalid-transition"}\n',
    );
    // A cancelled handoff no longer conflicts.
    expect((await coordinator("handoff", "open", "--harness", "codex", KIT)).code).toBe(EXIT_OK);
  });

  it("withholds wakes while a role sits ready, and wakes the target after complete", async () => {
    const { coordinator, kit, kitTarget, layout } = setup();
    expect((await coordinator("msg", "send", "--to", KIT, "--body", "Before.")).json).toMatchObject(
      { wake: { status: "accepted" } },
    );
    await kit("msg", "inbox");
    await coordinator("handoff", "open", "--harness", "codex", KIT);
    await kit("handoff", "ready");
    expect((await coordinator("msg", "send", "--to", KIT, "--body", "During.")).json).toMatchObject(
      { wake: { status: "guarded" } },
    );
    await coordinator("handoff", "send", "ho-1");
    await kitTarget("role", "join", KIT);
    const completed = await coordinator("handoff", "complete", "ho-1");
    expect(completed.json).toMatchObject({ released: [KIT], wakes: [{ role: KIT }] });
    // The wake is claimed for the Codex target (the fixture has no control socket, so the native
    // attempt itself does not succeed).
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const last = store.index.rows("wakes").findLast(({ role }) => role === KIT);
      expect(last).toMatchObject({ conversation: KIT_CODEX, harness: "codex" });
      expect(last?.detail).not.toBe("recipient-hold-active");
    } finally {
      store.close();
    }
  });
});

describe("role join --replace", () => {
  it("takes over a role bound to another conversation on the same harness", async () => {
    const { claude, kit, layout } = setup();
    const replacement = claude(STRANGER);
    const revision = readRegistry(layout).revision + 1;
    const joined = await replacement("role", "join", KIT, "--replace");
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({
      bound: true,
      conversation: STRANGER,
      replaced: { from: KIT_CLAUDE, revision },
      role: KIT,
    });
    expect(joined.json).not.toHaveProperty("rotation");
    expect(readRegistry(layout).roles[KIT]!.conversations).toEqual({
      claude: STRANGER,
      codex: KIT_CODEX,
    });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.events().at(-1)).toMatchObject({
        actor: { nativeId: STRANGER, role: KIT },
        kind: "session.started",
        payload: { nativeId: STRANGER, replaced: KIT_CLAUDE, role: KIT },
      });
    } finally {
      store.close();
    }
    // The replaced conversation is fenced out; the replacement resumes without --replace.
    expect((await kit("role", "join")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await replacement("role", "join", KIT, "--replace")).json).toMatchObject({
      bound: false,
    });
    expect((await replacement("role", "join")).json).not.toHaveProperty("replaced");
  });

  it("binds an unbound role as a first bind", async () => {
    const { stranger } = setup();
    expect(
      (await stranger("role", "join", "chibis-way-home/tech", "--replace")).json,
    ).toMatchObject({
      bound: true,
      conversation: STRANGER,
    });
  });

  it.each<{
    name: string;
    prepare?: (fixture: ReturnType<typeof setup>) => Promise<unknown>;
    caller?: (fixture: ReturnType<typeof setup>) => ReturnType<typeof cli>;
    address: string;
    err: string;
  }>([
    {
      address: `${GAME}/art`,
      err: "replace-other-harness: move it with handoff open",
      name: "a role on the other harness",
    },
    { address: `${GAME}/gameplay`, err: "session-held: phase held", name: "a held role" },
    {
      address: KIT,
      err: "role-in-handoff",
      name: "a role in an open handoff",
      prepare: ({ operator }) => operator("handoff", "open", "--harness", "codex", KIT),
    },
    {
      address: KIT,
      caller: ({ tech }) => tech,
      err: "caller-bound",
      name: "a session bound to another role",
    },
  ])("refuses $name and leaves the registry unchanged", async (input) => {
    const fixture = setup();
    await input.prepare?.(fixture);
    const before = readRegistry(fixture.layout);
    const caller = input.caller?.(fixture) ?? fixture.stranger;
    const refused = await caller("role", "join", input.address, "--replace");
    expect(refused.code).toBe(EXIT_REFUSED);
    const [error, reason] = input.err.split(": ");
    expect(JSON.parse(refused.err)).toEqual(reason === undefined ? { error } : { error, reason });
    expect(readRegistry(fixture.layout)).toEqual(before);
  });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    env: {
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmpdir(),
      PATH: process.env.PATH,
    },
  });
}

/** A repository at `repo` with `app/` committed and linked worktrees `.worktrees/<name>`. */
function checkout(repo: string, app: string, ...worktrees: string[]): void {
  mkdirSync(join(repo, app), { recursive: true });
  writeFileSync(join(repo, app, "README.md"), "app\n");
  git(repo, "init", "-q", "--initial-branch=main");
  git(repo, "add", join(app, "README.md"));
  git(repo, "commit", "-q", "-m", "Start");
  for (const name of worktrees) {
    git(repo, "worktree", "add", "-q", "-b", name, join(".worktrees", name));
  }
}

describe("role join from a linked worktree", () => {
  const APP = "chibis-way-home";
  const ROLE = `${APP}/tech`;
  const env = (id: string) => ({ CLAUDE_CODE_SESSION_ID: id, PATH: process.env.PATH });
  const synced = (directory: string) =>
    existsSync(join(directory, ".claude/skills/coordination-session/SKILL.md"));

  it("syncs skills into the app's primary checkout from any directory, storing no worktree", async () => {
    const { base, layout, root } = setup();
    const repo = join(base, APP);
    checkout(repo, ".", "chibis-0001");
    const joined = await cli(root, join(repo, ".worktrees/chibis-0001"), env(STRANGER))(
      "role",
      "join",
      ROLE,
    );
    expect(joined.json).toMatchObject({ bound: true, skillSync: { linked: true } });
    expect(synced(repo)).toBe(true);
    expect(synced(join(repo, ".worktrees/chibis-0001"))).toBe(false);
    expect(readRegistry(layout).roles[ROLE]).not.toHaveProperty("worktree");
  });

  it("syncs a monorepo app's skills into its subdirectory of the primary checkout", async () => {
    const { base, layout, root } = setup();
    // base holds the app at chibis-way-home/ in its own repository.
    checkout(base, APP);
    const joined = await cli(root, base, env(STRANGER))("role", "join", ROLE);
    expect(joined.json).toMatchObject({ bound: true, skillSync: { linked: true } });
    expect(synced(join(base, APP))).toBe(true);
    expect(readRegistry(layout).roles[ROLE]).not.toHaveProperty("worktree");
  });
});

describe("Claude sessions launched at the root", () => {
  const atRoot = ({ base, root }: ClearSetup, id: string) =>
    cli(root, root, {
      CLAUDE_CODE_SESSION_ID: id,
      CLAUDE_CONFIG_DIR: join(base, "claude-config"),
      PATH: process.env.PATH,
    });

  it("identifies each role by its conversation, through /clear and role check", async () => {
    const fixture = clearSetup();
    const { base, layout, root, transcript } = fixture;
    for (const [id, role] of [
      [COORDINATOR, "game-coordinator"],
      [KIT_CLAUDE, KIT],
    ] as const) {
      // Each join reads the registry the one before wrote.
      // eslint-disable-next-line no-await-in-loop
      const joined = await atRoot(fixture, id)("role", "join");
      expect(joined.json).toMatchObject({ conversation: id, role, session: { cwd: root } });
    }
    // The directory names no role: an unbound session there must give an address.
    expect((await atRoot(fixture, STRANGER)("role", "join")).code).toBe(EXIT_REFUSED);

    transcript(KIT_CLAUDE, "root");
    const cleared = atRoot(fixture, CLEARED);
    expect((await cleared("role", "join")).json).toMatchObject({
      role: KIT,
      rotation: { from: KIT_CLAUDE },
    });
    expect(readRegistry(layout).roles["game-coordinator"]!.conversations.claude).toBe(COORDINATOR);
    expect((await cleared("role", "check", KIT)).json).toMatchObject({ ok: true });
    // `/cd` moves the transcript to the checkout's project directory.
    const projects = join(base, "claude-config", "projects");
    mkdirSync(join(projects, "checkout"));
    renameSync(
      join(projects, "root", `${CLEARED}.jsonl`),
      join(projects, "checkout", `${CLEARED}.jsonl`),
    );
    expect((await cleared("role", "check", KIT)).json).toMatchObject({ ok: true });
  });

  it("takes over a role as a handoff target", async () => {
    const fixture = clearSetup();
    const { kitTarget, layout } = fixture;
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[KIT]!.harness = "codex";
    });
    expect((await kitTarget("handoff", "open", "--harness", "claude", KIT)).code).toBe(EXIT_OK);
    expect((await kitTarget("handoff", "ready")).code).toBe(EXIT_OK);
    const target = atRoot(fixture, CLEARED);
    const joined = await target("role", "join", KIT);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    for (const move of ["send", "complete"]) {
      // The moves are ordered.
      // eslint-disable-next-line no-await-in-loop
      const moved = await target("handoff", move, "ho-1");
      expect(moved.code, moved.err).toBe(EXIT_OK);
    }
    expect((await target("role", "join")).json).toMatchObject({ harness: "claude", role: KIT });
  });
});

describe("target-driven handoff", () => {
  it("lets a bound source open its own handoff and the target complete without a note", async () => {
    const { codex, kit } = setup();
    const opened = await kit("handoff", "open", "--harness", "codex", KIT);
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({ handoff: { id: "ho-1", scope: [KIT] } });
    const target = codex(FRESH_CODEX);
    expect((await target("role", "join", KIT)).code).toBe(EXIT_OK);
    expect((await kit("handoff", "ready")).code).toBe(EXIT_OK);
    expect((await target("handoff", "send", "ho-1")).code).toBe(EXIT_OK);
    expect((await target("handoff", "complete", "ho-1")).json).toMatchObject({
      handoff: { state: "completed" },
      started: [{ role: KIT, conversation: FRESH_CODEX }],
    });
  });

  it("completes an operator-opened pull without a source response and preserves existing state", async () => {
    const { codex, coordinator, kit, layout, operator } = setup();
    expect((await operator("hold", "set", "h-independent", KIT, "--reason", "Pause")).code).toBe(
      EXIT_OK,
    );
    expect((await kit("question", "open", "q-existing", "--title", "Proceed?")).code).toBe(EXIT_OK);
    const original = await coordinator("msg", "send", "--to", KIT, "--body", "Existing original");
    expect(original.code, original.err).toBe(EXIT_OK);
    const holds = await operator("hold", "list", KIT, "--state", "active");
    const questions = await operator("question", "list", KIT, "--state", "pending");
    expect(holds.json).toMatchObject({ holds: [{ id: "h-independent", state: "active" }] });
    expect(questions.json).toMatchObject({ questions: [{ id: "q-existing", role: KIT }] });

    // The source is unavailable from this point. The verified parking check belongs to the launcher.
    const target = codex(FRESH_CODEX);
    expect((await target("handoff", "open", "--harness", "codex", KIT)).err).toBe(
      '{"error":"caller-unbound"}\n',
    );
    expect((await operator("handoff", "open", "--harness", "codex", KIT)).json).toMatchObject({
      handoff: { id: "ho-1", scope: [KIT], state: "preparing" },
    });
    expect((await target("role", "join", KIT)).code).toBe(EXIT_OK);
    expect((await target("msg", "inbox", "--peek")).json).toMatchObject({ count: 1, role: KIT });
    expect((await target("handoff", "ready", KIT)).code).toBe(EXIT_OK);
    expect((await target("handoff", "send", "ho-1")).code).toBe(EXIT_OK);
    expect((await target("handoff", "complete", "ho-1")).json).toMatchObject({
      handoff: { state: "completed" },
      released: [KIT],
      started: [{ role: KIT, conversation: FRESH_CODEX }],
    });
    expect(readRegistry(layout).roles[KIT]).toMatchObject({ harness: "codex" });
    expect(await operator("hold", "list", KIT, "--state", "active")).toEqual(holds);
    expect(await operator("question", "list", KIT, "--state", "pending")).toEqual(questions);
    expect((await target("msg", "inbox")).json).toMatchObject({
      count: 1,
      messages: [{ body: "Existing original" }],
      role: KIT,
    });
  });

  it("lets the recorded target message, ready its source, send and complete", async () => {
    const { codex, kit, layout, operator } = setup();
    await operator("handoff", "open", "--harness", "codex", KIT);
    const target = codex(FRESH_CODEX);
    expect((await target("msg", "send", "--to", KIT, "--body", "Note?")).err).toBe(
      '{"error":"caller-unbound"}\n',
    );
    const declared = await target("msg", "send", "--to", KIT, "--from", KIT, "--body", "Note?");
    expect(declared.json).toMatchObject({
      message: { fromConversation: null, senderVerification: "declared" },
    });
    expect((await target("role", "join", KIT)).json).toMatchObject({ bound: true, role: KIT });
    const asked = await target("msg", "send", "--to", KIT, "--key", "ask-ho-1", "--body", "Note?");
    expect(asked.code, asked.err).toBe(EXIT_OK);
    expect(asked.json).toMatchObject({
      message: { from: KIT, fromConversation: FRESH_CODEX, senderVerification: "verified" },
    });
    // The source tells the two sides apart by the sending conversation.
    const note = await kit("msg", "send", "--to", KIT, "--key", "handoff-note-ho-1", "--body", "N");
    expect(note.json).toMatchObject({ message: { fromConversation: KIT_CLAUDE } });
    expect((await target("msg", "inbox")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await target("msg", "inbox", "--peek")).json).toMatchObject({ count: 3, role: KIT });
    // Without an address a session marks its own side: the target is not the source.
    expect((await target("handoff", "ready")).err).toBe('{"error":"not-source"}\n');
    expect((await target("handoff", "ready", TECH_ROLE)).err).toBe('{"error":"caller-unbound"}\n');
    expect((await target("handoff", "cancel", "ho-1")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await target("handoff", "ready", KIT)).json).toMatchObject({ duplicate: false });
    expect((await target("handoff", "send", "ho-1")).json).toMatchObject({
      handoff: { state: "sent" },
    });
    const completed = await target("handoff", "complete", "ho-1");
    expect(completed.code, completed.err).toBe(EXIT_OK);
    expect(completed.json).toMatchObject({
      handoff: { roles: [{ role: KIT, target: FRESH_CODEX }], state: "completed" },
      released: [KIT],
      started: [{ conversation: FRESH_CODEX, role: KIT }],
      wakes: [{ role: KIT }],
    });
    expect((await target("handoff", "complete", "ho-1")).json).toMatchObject({
      duplicate: true,
      started: [],
    });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.index.get("sessions", [KIT])).toMatchObject({
        harness: "codex",
        native_id: FRESH_CODEX,
      });
      const ready = store.events().find((event) => event.kind === "handoff.ready");
      expect(ready?.actor).toMatchObject({ nativeId: FRESH_CODEX, role: KIT });
    } finally {
      store.close();
    }
    // Complete makes the target the role and fences out the source.
    expect((await target("msg", "inbox")).json).toMatchObject({ role: KIT });
    expect((await kit("msg", "inbox")).err).toBe('{"error":"caller-unbound"}\n');
  });

  it("records an unbound source role's target without activating it", async () => {
    const { codex, layout, operator } = setup();
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      delete draft.roles[KIT]!.conversations.claude;
    });
    await operator("handoff", "open", "--harness", "codex", KIT);
    const target = codex(FRESH_CODEX);
    expect((await target("role", "join", KIT)).json).toMatchObject({
      bound: true,
      handoff: { id: "ho-1", state: "preparing" },
    });
    expect(readRegistry(layout).roles[KIT]).not.toHaveProperty("harness");
    expect((await target("msg", "inbox")).err).toBe('{"error":"caller-unbound"}\n');
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.index.get("sessions", [KIT])).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("rolls back completion and all target starts if a later start fails", async () => {
    const { codex, kit, layout, operator, tech, techTarget } = setup();
    await operator("handoff", "open", "--harness", "codex", KIT, TECH_ROLE);
    const target = codex(FRESH_CODEX);
    await target("role", "join", KIT);
    await techTarget("role", "join", TECH_ROLE);
    await operator("handoff", "ready", KIT);
    await operator("handoff", "ready", TECH_ROLE);
    await operator("handoff", "send", "ho-1");
    const append = Store.prototype.append;
    const failure = vi.spyOn(Store.prototype, "append").mockImplementation(function (
      this: Store,
      input,
    ) {
      if (input.kind === "session.started" && input.payload.role === KIT) {
        throw new Error("injected start failure");
      }
      return append.call(this, input);
    });
    try {
      expect((await operator("handoff", "complete", "ho-1")).err).toContain(
        "injected start failure",
      );
    } finally {
      failure.mockRestore();
    }
    expect((await operator("handoff", "show", "ho-1")).json).toMatchObject({
      handoff: { state: "sent" },
    });
    // The registry selection has already reached disk, as it could after an interrupted commit.
    expect(readRegistry(layout).roles[KIT]).toMatchObject({ harness: "codex" });
    expect(readRegistry(layout).roles[TECH_ROLE]).toMatchObject({ harness: "codex" });
    expect((await kit("msg", "inbox")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await tech("msg", "inbox")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await target("msg", "inbox")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await techTarget("question", "open", "--title", "Premature?")).err).toBe(
      '{"error":"caller-unbound"}\n',
    );
    expect((await target("handoff", "cancel", "ho-1")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await target("role", "join")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await target("role", "join", KIT)).json).toMatchObject({
      bound: false,
      handoff: { state: "sent" },
    });
    expect((await target("msg", "inbox", "--peek")).json).toMatchObject({ role: KIT });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.index.get("sessions", [KIT])).toBeUndefined();
      expect(store.index.get("sessions", [TECH_ROLE])).toBeUndefined();
    } finally {
      store.close();
    }
    expect((await target("handoff", "complete", "ho-1")).json).toMatchObject({
      handoff: { state: "completed" },
      started: [{ role: TECH_ROLE }, { role: KIT }],
    });
    expect((await target("msg", "inbox")).json).toMatchObject({ role: KIT });
    expect((await techTarget("msg", "inbox")).json).toMatchObject({ role: TECH_ROLE });
    expect((await operator("handoff", "complete", "ho-1")).json).toMatchObject({
      duplicate: true,
      started: [],
    });
  });

  it("refuses a second target session unless it takes the target over with --replace", async () => {
    const { codex, kitTarget, layout, operator } = setup();
    await operator("handoff", "open", "--harness", "codex", KIT);
    const first = codex(FRESH_CODEX);
    expect((await first("role", "join", KIT)).json).toMatchObject({ bound: true });
    expect(JSON.parse((await kitTarget("role", "join", KIT)).err)).toEqual({
      error: "handoff-target-bound",
      reason: "take the target over with role join --replace",
    });
    expect(readRegistry(layout).roles[KIT]!.conversations.codex).toBe(FRESH_CODEX);
    const replaced = await kitTarget("role", "join", KIT, "--replace");
    expect(replaced.code, replaced.err).toBe(EXIT_OK);
    expect(replaced.json).toMatchObject({ bound: true, replaced: { from: FRESH_CODEX } });
    expect(readRegistry(layout).roles[KIT]!.conversations.codex).toBe(KIT_CODEX);
    expect((await first("handoff", "send", "ho-1")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await operator("handoff", "show", "ho-1")).json).toMatchObject({
      handoff: { roles: [{ role: KIT, target: KIT_CODEX }] },
    });
    const returned = await first("role", "join", KIT, "--replace");
    expect(returned.json).toMatchObject({ bound: true, replaced: { from: KIT_CODEX } });
    expect(readRegistry(layout).roles[KIT]!.conversations.codex).toBe(FRESH_CODEX);
    expect((await first("role", "join", KIT, "--replace")).json).toMatchObject({ bound: false });
    expect((await operator("handoff", "show", "ho-1")).json).toMatchObject({
      handoff: { roles: [{ role: KIT, target: FRESH_CODEX }] },
    });
    expect((await kitTarget("handoff", "send", "ho-1")).err).toBe('{"error":"caller-unbound"}\n');
    // Without an open handoff to its harness, --replace still refuses the other harness.
    await operator("handoff", "cancel", "ho-1");
    expect((await first("role", "join", KIT, "--replace")).err).toContain(
      '"error":"replace-other-harness"',
    );
  });
});

describe("handoff wait", () => {
  function clock() {
    let now = 0;
    const slept: number[] = [];
    return {
      ports: (onSleep: () => Promise<unknown> = async () => {}) => ({
        now: () => now,
        sleep: async (ms: number) => {
          slept.push(ms);
          now += ms;
          await onSleep();
        },
      }),
      slept,
    };
  }

  it("returns once the handoff reaches the state and times out with the last view", async () => {
    const { kit, layout, operator } = setup();
    await operator("handoff", "open", "--harness", "codex", KIT);
    const context = { clock: TEST_CLOCK, env: {}, layout };
    const ready = clock();
    const reached = await storeHandoffWait(
      context,
      { id: "ho-1", timeoutMs: 60_000, until: "ready" },
      ready.ports(() => kit("handoff", "ready")),
    );
    expect(reached).toMatchObject({ handoff: { state: "preparing" }, schema: 1 });
    expect(reached).not.toHaveProperty("timedOut");
    expect(ready.slept).toEqual([2000]);
    const waiting = clock();
    const timedOut = await storeHandoffWait(
      context,
      { id: "ho-1", timeoutMs: 5000, until: "sent" },
      waiting.ports(),
    );
    expect(timedOut).toMatchObject({ handoff: { state: "preparing" }, timedOut: true });
    expect(waiting.slept).toEqual([2000, 2000, 1000]);
    await expect(
      storeHandoffWait(context, { id: "ho-9", timeoutMs: 0, until: "sent" }, clock().ports()),
    ).rejects.toMatchObject({ code: "handoff-missing" });
  });

  it("exits 1 on timeout, 3 once cancelled before the state and 0 when closed", async () => {
    const { operator } = setup();
    await operator("handoff", "open", "--harness", "codex", KIT);
    const timedOut = await operator(
      "handoff",
      "wait",
      "ho-1",
      "--until",
      "closed",
      "--timeout",
      "0",
    );
    expect(timedOut).toMatchObject({ code: 1, json: { timedOut: true } });
    await operator("handoff", "cancel", "ho-1");
    expect(await operator("handoff", "wait", "ho-1", "--until", "ready")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"handoff-cancelled"}\n',
    });
    expect(await operator("handoff", "wait", "ho-1", "--until", "closed")).toMatchObject({
      code: EXIT_OK,
      json: { handoff: { state: "cancelled" } },
    });
    expect((await operator("handoff", "wait", "ho-1", "--until", "gone")).code).toBe(EXIT_USAGE);
    expect(
      (await operator("handoff", "wait", "ho-1", "--until", "ready", "--timeout", "2h")).code,
    ).toBe(EXIT_USAGE);
    expect((await operator("handoff", "wait", "ho-2", "--until", "ready")).err).toBe(
      '{"error":"handoff-missing"}\n',
    );
  });
});

describe("handoff ready ADDRESS", () => {
  it("lets another session or the operator recover a role whose source session ended", async () => {
    const { coordinator, kitTarget, layout, operator, techTarget } = setup();
    await operator("handoff", "open", "--harness", "codex", KIT, TECH_ROLE);
    const byPeer = await coordinator("handoff", "ready", KIT);
    expect(byPeer.code, byPeer.err).toBe(EXIT_OK);
    expect(byPeer.json).toMatchObject({ duplicate: false });
    expect((await coordinator("handoff", "ready", KIT)).json).toMatchObject({ duplicate: true });
    const byOperator = await operator("handoff", "ready", TECH_ROLE);
    expect(byOperator.code, byOperator.err).toBe(EXIT_OK);
    expect((await operator("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [
        { id: "handoff-ho-1-art-kit", role: KIT },
        { id: "handoff-ho-1-archies-dog-walks-tech", role: TECH_ROLE },
      ],
    });
    expect((await operator("handoff", "send", "ho-1")).code).toBe(EXIT_OK);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const events = store
        .events()
        .filter((event) => event.kind === "handoff.ready" || event.kind === "hold.set");
      expect(events.map((event) => [event.kind, event.actor.role, event.payload.role])).toEqual([
        ["handoff.ready", "game-coordinator", KIT],
        ["hold.set", "game-coordinator", KIT],
        ["handoff.ready", "coordination-kit/operator", TECH_ROLE],
        ["hold.set", "coordination-kit/operator", TECH_ROLE],
      ]);
    } finally {
      store.close();
    }
    await kitTarget("role", "join", KIT);
    await techTarget("role", "join", TECH_ROLE);
    expect((await operator("handoff", "complete", "ho-1")).json).toMatchObject({
      released: [TECH_ROLE, KIT],
    });
  });

  it("refuses a role on another harness than its handoff source", async () => {
    const { layout, operator } = setup();
    await operator("handoff", "open", "--harness", "codex", KIT);
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[KIT]!.harness = "codex";
    });
    expect((await operator("handoff", "ready", KIT)).err).toBe('{"error":"not-source"}\n');
  });
});

describe("handoff open scope", () => {
  it("opens for every role of an app, or every role not on the harness", async () => {
    const { layout, operator } = setup();
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      delete draft.roles[`${GAME}/art`]!.harness;
      draft.roles[`${GAME}/art`]!.conversations.claude = "00000000-0000-4000-8000-0000000000ed";
    });
    expect((await operator("handoff", "open", "--harness", "codex", GAME)).json).toMatchObject({
      handoff: { scope: [`${GAME}/art`, `${GAME}/gameplay`, TECH_ROLE] },
    });
    await operator("handoff", "cancel", "ho-1");
    expect((await operator("handoff", "open", "--harness", "codex")).json).toMatchObject({
      handoff: { scope: [`${GAME}/art`, `${GAME}/gameplay`, TECH_ROLE, KIT, "game-coordinator"] },
    });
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

  it("act as the role whose bound Codex conversation spawned them", async () => {
    const { base, layout, root } = setup();
    const home = join(base, "codex-home");
    rollout(home, "2024/06/09", CHILD, ART);
    rollout(home, "2024/06/10", GRANDCHILD, CHILD);
    const before = readRegistry(layout);
    for (const thread of [CHILD, GRANDCHILD]) {
      const child = cli(root, base, {
        CODEX_HOME: home,
        CODEX_THREAD_ID: thread,
        PATH: process.env.PATH,
      });
      // eslint-disable-next-line no-await-in-loop
      const joined = await child("role", "join");
      expect(joined.code, joined.err).toBe(EXIT_OK);
      expect(joined.json).toMatchObject({ bound: false, conversation: ART, role: `${GAME}/art` });
      // eslint-disable-next-line no-await-in-loop
      expect((await child("role", "join", KIT)).err).toBe('{"error":"caller-bound"}\n');
    }
    expect(readRegistry(layout)).toEqual(before);
    const orphan = cli(root, base, {
      CODEX_HOME: join(base, "elsewhere"),
      CODEX_THREAD_ID: CHILD,
      PATH: process.env.PATH,
    });
    expect((await orphan("role", "join")).err).toBe('{"error":"caller-unbound"}\n');
  });
});
