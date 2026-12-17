import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { makeFixture, TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store, storePath } from "../../store/db.ts";
import { storeJoin } from "../../store/sessions/service.ts";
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
      worktree: "../art-kit/.worktrees/coordinator",
    };
  });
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

describe("join", () => {
  it("records the session and prints binding, checkpoint and counts, repeatably", async () => {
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
    const first = await kit("join");
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({
      bound: false,
      checkpoint: ".coordination-kit/handoffs/art-kit/current.md",
      conversation: KIT_CLAUDE,
      counts: { holds: 1, inbox: 1, questions: 1 },
      handoffs: [],
      harness: "claude",
      registry: { ownership: "active", phase: null },
      role: KIT,
      schema: 1,
      session: { cwd: base, version: expect.any(String) },
      skillSync: { harness: "claude", status: "synced" },
    });
    // A single-role app works from the host root, where the managed skills land.
    expect(existsSync(join(root, ".claude/skills/coordination-lifecycle/SKILL.md"))).toBe(true);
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
    const second = await kit("join", KIT);
    expect(second.code, second.err).toBe(EXIT_OK);
    expect(second.json).not.toHaveProperty("skillSync");
    expect((second.json!.session as { seq: number }).seq).toBeGreaterThan(
      (first.json!.session as { seq: number }).seq,
    );
  });

  it("counts canonical and historical policy app holds", async () => {
    const { append, tech } = setup();
    const actor = { nativeId: COORDINATOR, role: "game-coordinator" };
    const scope = `app:${GAME}`;
    append(actor, [
      {
        key: "hold.set:historical",
        kind: "hold.set",
        payload: { id: "historical", reason: "Earlier hold.", role: actor.role, scope },
      },
      {
        key: "hold.policy-set:policy-historical",
        kind: "hold.policy-set",
        payload: {
          approval: "original",
          id: "policy-historical",
          issuer: actor.role,
          reason: "Earlier policy.",
          scope,
        },
      },
    ]);
    expect((await tech("join")).json).toMatchObject({ counts: { holds: 2 } });
    append(actor, [
      { key: "hold.released:historical", kind: "hold.released", payload: { id: "historical" } },
    ]);
    expect((await tech("join")).json).toMatchObject({ counts: { holds: 1 } });
  });

  it("refuses a pre-20 pointer to an external state root before writing", async () => {
    const { base, kit, layout } = setup();
    writeFileSync(
      join(layout.varDir, "work-protocol.json"),
      JSON.stringify({ schema: 2, stateRoot: join(base, "state") }),
    );
    const joined = await kit("join");
    expect(joined.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(joined.err)).toMatchObject({ error: "external-state-root" });
    expect(existsSync(storePath(layout))).toBe(false);
  });

  it("keeps the exact role key under the configured handoffs directory", async () => {
    const { layout } = setup();
    const context = {
      ...TEST_CONTEXT,
      env: { CLAUDE_CODE_SESSION_ID: TECH, PATH: process.env.PATH },
      layout: { ...layout, handoffsDir: join(layout.root, ".coordination-kit", "handoffs") },
    };
    const result = await storeJoin(context, { cwd: layout.root, version: "9.0.0" });
    expect(result).toMatchObject({
      checkpoint: ".coordination-kit/handoffs/archies-dog-walks/tech/current.md",
    });
  });

  it("binds a configured role on the harness it first joins from", async () => {
    const { claude, codex, layout, stranger } = setup();
    const before = readRegistry(layout);
    const tech = await stranger("join", "chibis-way-home/tech");
    expect(tech.code, tech.err).toBe(EXIT_OK);
    expect(tech.json).toMatchObject({
      bound: true,
      conversation: STRANGER,
      harness: "claude",
      registry: { revision: before.revision + 1 },
      role: "chibis-way-home/tech",
      skillSync: { status: "synced" },
    });
    // A multi-role app works from its own directory.
    const app = join(layout.root, "..", "chibis-way-home");
    expect(existsSync(join(app, ".claude/skills/.coordination-kit.json"))).toBe(true);
    const art = await codex(FRESH_CODEX)("join", "chibis-way-home/art");
    expect(art.json).toMatchObject({ bound: true, harness: "codex" });
    const roles = readRegistry(layout).roles;
    expect(roles["chibis-way-home/tech"]).toEqual({
      conversations: { claude: STRANGER },
      ownership: "active",
      worktree: "../chibis-way-home",
    });
    expect(roles["chibis-way-home/art"]).toMatchObject({
      conversations: { codex: FRESH_CODEX },
      harness: "codex",
    });
    expect((await stranger("join")).json).toMatchObject({ bound: false });
    const other = claude("00000000-0000-4000-8000-0000000000eb");
    expect((await other("join", "chibis-way-home/tech")).err).toBe(
      '{"error":"role-bound","reason":"take it over with join --replace"}\n',
    );
    // A role bound on the other harness moves only through a handoff.
    const elsewhere = codex("00000000-0000-4000-8000-0000000000ec");
    expect((await elsewhere("join", "chibis-way-home/tech")).err).toBe(
      '{"error":"role-bound","reason":"move it with handoff open"}\n',
    );
  });

  it("writes the first registry when a workspace has none", async () => {
    const { root } = makeFixture();
    const layout = loadLayout(root);
    const env = { CODEX_THREAD_ID: FRESH_CODEX, PATH: process.env.PATH };
    const joined = await cli(root, root, env)("join", "game-coordinator");
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(readRegistry(layout)).toMatchObject({
      harness: "codex",
      host: { root: "." },
      revision: 1,
      roles: { "game-coordinator": { conversations: { codex: FRESH_CODEX }, worktree: "." } },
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
    expect(await kit("join", `${KIT}/coordinator`)).toMatchObject({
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
    const joined = await kit("join", `${KIT}/coordinator`);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({ role: `${KIT}/coordinator` });
  });

  it("replays historical operator handoff events recorded with a null role", async () => {
    const { layout, operator } = setup();
    // Before Coordination Kit 20 a plain shell recorded the operator with a null role.
    const shell = { nativeId: null, role: null };
    const store = Store.forLayout(TEST_CONTEXT, layout);
    let seqs: number[];
    try {
      seqs = [
        store.append({
          actor: shell,
          key: "handoff.opened:h-9",
          kind: "handoff.opened",
          payload: {
            from: "claude",
            id: "h-9",
            roles: [{ from: "claude", role: TECH_ROLE }],
            to: "codex",
          },
        }),
        store.append({
          actor: shell,
          key: "handoff.state:h-9:cancelled",
          kind: "handoff.state",
          payload: { from: "preparing", id: "h-9", state: "cancelled" },
        }),
      ].map(({ event }) => event.seq);
    } finally {
      store.close();
    }
    const records = join(storePath(layout), "coordinator", "handoffs", "h-9");
    for (const seq of seqs) {
      expect(existsSync(join(records, `${seq}.json`)), String(seq)).toBe(true);
      expect(existsSync(join(storePath(layout), "legacy", "quarantine", `${seq}.json`))).toBe(
        false,
      );
    }
    const rebuilt = await operator("store", "rebuild");
    expect(rebuilt.code, rebuilt.err).toBe(EXIT_OK);
    expect((await operator("handoff", "show", "h-9")).json).toMatchObject({
      handoff: { id: "h-9", state: "cancelled" },
    });
  });

  it("refuses a plain shell, an unbound or held caller and a wrong target", async () => {
    const { base, gameplay, kit, layout, operator, root, stranger } = setup();
    const before = readRegistry(layout);
    expect((await operator("join", KIT)).err).toBe('{"error":"session-required"}\n');
    expect((await stranger("join")).err).toBe('{"error":"caller-unbound"}\n');
    const held = await gameplay("join");
    expect(held.code).toBe(EXIT_REFUSED);
    expect(held.err).toBe('{"error":"session-held","reason":"phase held"}\n');
    expect((await stranger("join", TECH_ROLE)).err).toBe(
      '{"error":"role-bound","reason":"take it over with join --replace"}\n',
    );
    expect((await stranger("join", GAME)).err).toBe(
      '{"error":"role-ambiguous","reason":"address one role as archies-dog-walks/ROLE or use --default-role"}\n',
    );
    expect((await stranger("join", GAME, "--replace")).err).toBe(
      '{"error":"role-ambiguous","reason":"address one role as archies-dog-walks/ROLE or use --default-role"}\n',
    );
    // --default-role resolves the app to its default role, here a bound one.
    expect((await stranger("join", GAME, "--default-role")).err).toBe(
      '{"error":"role-bound","reason":"take it over with join --replace"}\n',
    );
    expect((await stranger("join", TECH_ROLE, "--default-role")).code).toBe(EXIT_USAGE);
    expect((await stranger("join", "--default-role")).code).toBe(EXIT_USAGE);
    expect((await stranger("join", "--replace")).code).toBe(EXIT_USAGE);
    expect((await stranger("join", "unknown-app")).err).toBe('{"error":"role-unconfigured"}\n');
    expect((await stranger("join", `${KIT}/tech`)).err).toBe('{"error":"role-unconfigured"}\n');
    expect((await kit("join", TECH_ROLE)).err).toBe('{"error":"caller-bound"}\n');
    expect((await stranger("join", "Bad App")).code).toBe(EXIT_USAGE);
    expect((await stranger("join", KIT, TECH_ROLE)).code).toBe(EXIT_USAGE);
    expect((await stranger("join", "--role", KIT)).code).toBe(EXIT_USAGE);
    expect((await kit("join", "--native-id", KIT_CLAUDE)).code).toBe(EXIT_USAGE);
    const both = cli(root, base, {
      CLAUDE_CODE_SESSION_ID: KIT_CLAUDE,
      CODEX_THREAD_ID: TECH_CODEX,
    });
    expect((await both("join")).err).toBe('{"error":"caller-ambiguous"}\n');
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
    /** Write CLEARED's transcript in `project`, derived from `from`. */
    transcript(from: string, project = "project-a", via = "clear") {
      const dir = join(config, "projects", project);
      mkdirSync(dir, { recursive: true });
      const header = {
        sessionId: CLEARED,
        sessions: [{ id: from, type: "claude_code_session", via }],
        type: "derived-from",
        v: 1,
      };
      writeFileSync(
        join(dir, `${CLEARED}.jsonl`),
        `${JSON.stringify(header)}\n${JSON.stringify({ type: "user" })}\n`,
      );
    },
  };
}

type ClearSetup = ReturnType<typeof clearSetup>;

describe("join after /clear", () => {
  it.each([[], [KIT]])(
    "rebinds the cleared Claude role and names the rotation once %j",
    async (...address) => {
      const { cleared, kit, layout, transcript } = clearSetup();
      transcript(KIT_CLAUDE);
      const revision = readRegistry(layout).revision + 1;
      const started = await cleared("join", ...address);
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
      expect((await kit("join")).err).toBe('{"error":"caller-unbound"}\n');
      const again = await cleared("join");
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
      err: "role-bound: take it over with join --replace",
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
        await coordinator("handoff", "open", "codex", KIT);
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
    const refused = await fixture.cleared("join", ...args);
    expect(refused.code).toBe(EXIT_REFUSED);
    const [error, reason] = err.split(": ");
    expect(JSON.parse(refused.err)).toEqual(reason === undefined ? { error } : { error, reason });
    expect(readRegistry(fixture.layout)).toEqual(before);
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
  it("runs open, ready, send, target join and complete", async () => {
    const { codex, coordinator, kit, layout, operator, tech, techTarget } = setup();
    const opened = await coordinator("handoff", "open", "codex", KIT, TECH_ROLE);
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      duplicate: false,
      handoff: {
        from: "claude",
        id: "h-1",
        scope: [TECH_ROLE, KIT],
        state: "preparing",
        to: "codex",
      },
      schema: 1,
    });
    expect((await kit("handoff", "ready")).json).toMatchObject({ duplicate: false });
    expect((await kit("handoff", "ready")).json).toMatchObject({ duplicate: true });
    expect((await coordinator("handoff", "send", "h-1")).err).toBe(
      '{"error":"handoff-not-ready"}\n',
    );
    await tech("handoff", "ready");
    expect((await kit("join")).json).toMatchObject({
      counts: { holds: 1 },
      handoffs: [{ id: "h-1", readyAt: expect.any(String), state: "preparing", to: "codex" }],
    });
    expect((await coordinator("handoff", "send", "h-1")).json).toMatchObject({
      handoff: { state: "sent" },
      released: [],
    });
    // A target session registers its conversation but starts no session before complete.
    const fresh = codex(FRESH_CODEX);
    expect((await fresh("join", KIT)).json).toMatchObject({
      bound: true,
      conversation: FRESH_CODEX,
      handoff: { id: "h-1", state: "sent" },
      harness: "codex",
      role: KIT,
    });
    expect((await fresh("join", KIT)).json).toMatchObject({ bound: false });
    expect(readRegistry(layout).roles[KIT]!.conversations.codex).toBe(FRESH_CODEX);
    expect((await fresh("join")).err).toBe('{"error":"caller-unbound"}\n');
    const completed = await operator("handoff", "complete", "h-1");
    expect(completed.code, completed.err).toBe(EXIT_OK);
    expect(completed.json).toMatchObject({
      handoff: { state: "completed" },
      registry: { revision: readRegistry(layout).revision },
      released: [TECH_ROLE, KIT],
      wakes: [{ role: TECH_ROLE }, { role: KIT }],
    });
    expect((await operator("handoff", "complete", "h-1")).json).toMatchObject({
      duplicate: true,
    });
    // Complete fences out the source sessions and admits the targets.
    expect((await kit("join")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await fresh("join")).json).toMatchObject({ harness: "codex", role: KIT });
    expect((await techTarget("join")).json).toMatchObject({ conversation: TECH_CODEX });
    const shown = await operator("handoff", "show", "h-1");
    expect(await operator("handoff", "show", "h-1")).toEqual(shown);
    expect(shown.json).toMatchObject({
      handoff: {
        roles: [
          { readyAt: expect.any(String), role: TECH_ROLE },
          { readyAt: expect.any(String), role: KIT },
        ],
        state: "completed",
      },
      holds: [
        { id: "handoff-h-1-art-kit", role: KIT, state: "released" },
        { id: "handoff-h-1-archies-dog-walks-tech", role: TECH_ROLE, state: "released" },
      ],
    });
    expect((await operator("handoff", "show")).json).toMatchObject({ handoff: { id: "h-1" } });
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
    await operator("handoff", "open", "codex", "game-coordinator");
    await coordinator("handoff", "ready");
    await operator("handoff", "send", "h-1");
    expect((await operator("handoff", "complete", "h-1")).err).toBe(
      '{"error":"handoff-target-unbound"}\n',
    );
    expect((await codex(FRESH_CODEX)("join", "game-coordinator")).code).toBe(EXIT_OK);
    expect((await operator("handoff", "complete", "h-1")).code).toBe(EXIT_OK);
  });

  it("preserves handoff participation, conflicts and order", async () => {
    const { coordinator, kit, operator, tech } = setup();
    expect((await coordinator("handoff", "open", "claude", KIT)).err).toBe(
      '{"error":"already-on-target"}\n',
    );
    expect((await coordinator("handoff", "open", "codex", "nobody")).err).toBe(
      '{"error":"role-unregistered"}\n',
    );
    expect((await coordinator("handoff", "open", "codex", "chibis-way-home")).err).toBe(
      '{"error":"role-unregistered"}\n',
    );
    for (const args of [
      [],
      ["other", KIT],
      ["codex", "chibis-way-home/*"],
      ["codex", "Bad App"],
      ["codex", KIT, "--to", "codex"],
      ["codex", "--role", KIT],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await coordinator("handoff", "open", ...args)).code, args.join(" ")).toBe(EXIT_USAGE);
    }
    await coordinator("handoff", "open", "codex", KIT);
    expect((await coordinator("handoff", "open", "codex", KIT, TECH_ROLE)).err).toBe(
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
    expect((await kit("handoff", "send", "h-1")).err).toBe('{"error":"handoff-not-ready"}\n');
    expect((await coordinator("handoff", "complete", "h-1")).err).toBe(
      '{"error":"invalid-transition"}\n',
    );
    expect((await coordinator("handoff", "send")).code).toBe(EXIT_USAGE);
    expect((await operator("handoff", "show", "h-9")).err).toBe('{"error":"handoff-missing"}\n');
    for (const words of [
      ["handoff", "state", "h-1", "sent"],
      ["handoff", "active"],
      ["session", "start"],
      ["project", "register"],
      ["harness", "select"],
      ["harness", "ready"],
      ["harness", "doctor"],
      ["skills", "sync"],
      ["tools", "install"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await operator(...words)).code, words.join(" ")).toBe(EXIT_USAGE);
    }
  });

  it("cancels from an open state, restores the source harness and releases the holds", async () => {
    const { coordinator, kit, layout, operator, tech } = setup();
    await operator("handoff", "open", "codex");
    await kit("handoff", "ready");
    expect((await operator("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [{ id: "handoff-h-1-art-kit", role: KIT }],
    });
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[KIT]!.harness = "codex";
    });
    const cancelled = await operator("handoff", "cancel", "h-1");
    expect(cancelled.json).toMatchObject({ handoff: { state: "cancelled" }, released: [KIT] });
    expect(readRegistry(layout).roles[KIT]).not.toHaveProperty("harness");
    expect((await operator("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [],
    });
    expect((await tech("handoff", "ready")).err).toBe('{"error":"not-in-handoff"}\n');
    expect((await coordinator("handoff", "send", "h-1")).err).toBe(
      '{"error":"invalid-transition"}\n',
    );
    // A cancelled handoff no longer conflicts.
    expect((await coordinator("handoff", "open", "codex", KIT)).code).toBe(EXIT_OK);
  });

  it("withholds wakes while a role sits ready, and wakes the target after complete", async () => {
    const { coordinator, kit, layout } = setup();
    expect((await coordinator("msg", "send", "--to", KIT, "--body", "Before.")).json).toMatchObject(
      { wake: { status: "accepted" } },
    );
    await kit("msg", "inbox");
    await coordinator("handoff", "open", "codex", KIT);
    await kit("handoff", "ready");
    expect((await coordinator("msg", "send", "--to", KIT, "--body", "During.")).json).toMatchObject(
      { wake: { status: "guarded" } },
    );
    await coordinator("handoff", "send", "h-1");
    const completed = await coordinator("handoff", "complete", "h-1");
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

describe("join --replace", () => {
  it("takes over a role bound to another conversation on the same harness", async () => {
    const { claude, kit, layout } = setup();
    const replacement = claude(STRANGER);
    const revision = readRegistry(layout).revision + 1;
    const joined = await replacement("join", KIT, "--replace");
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
    expect((await kit("join")).err).toBe('{"error":"caller-unbound"}\n');
    expect((await replacement("join", KIT, "--replace")).json).toMatchObject({ bound: false });
    expect((await replacement("join")).json).not.toHaveProperty("replaced");
  });

  it("binds an unbound role as a first bind", async () => {
    const { stranger } = setup();
    expect((await stranger("join", "chibis-way-home/tech", "--replace")).json).toMatchObject({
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
      prepare: ({ operator }) => operator("handoff", "open", "codex", KIT),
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
    const refused = await caller("join", input.address, "--replace");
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

describe("join worktree", () => {
  const APP = "chibis-way-home";
  const ROLE = `${APP}/tech`;
  const env = (id: string) => ({ CLAUDE_CODE_SESSION_ID: id, PATH: process.env.PATH });

  it.each([
    { cwd: ".worktrees/tech", name: "a linked worktree", worktree: `../${APP}/.worktrees/tech` },
    {
      cwd: ".worktrees/tech/src",
      name: "below a linked worktree",
      worktree: `../${APP}/.worktrees/tech`,
    },
    { cwd: ".", name: "the app's main checkout", worktree: `../${APP}` },
  ])("records the session's checkout on a first bind from $name", async (input) => {
    const { base, layout, root } = setup();
    const repo = join(base, APP);
    checkout(repo, ".", "tech");
    mkdirSync(join(repo, ".worktrees/tech/src"));
    const joined = await cli(root, join(repo, input.cwd), env(STRANGER))("join", ROLE);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(readRegistry(layout).roles[ROLE]!.worktree).toBe(input.worktree);
  });

  it("records the app path from an unrelated checkout", async () => {
    const { base, layout, root } = setup();
    checkout(join(base, APP), ".", "tech");
    const joined = await cli(root, root, env(STRANGER))("join", ROLE);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(readRegistry(layout).roles[ROLE]!.worktree).toBe(`../${APP}`);
  });

  it("keeps an existing record's worktree on later joins from other worktrees", async () => {
    const { base, layout, root } = setup();
    const repo = join(base, APP);
    checkout(repo, ".", "tech", "other");
    const other = join(repo, ".worktrees/other");
    const first = await cli(root, join(repo, ".worktrees/tech"), env(STRANGER))("join", ROLE);
    expect(first.code, first.err).toBe(EXIT_OK);
    const replaced = await cli(root, other, env(CLEARED))("join", ROLE, "--replace");
    expect(replaced.json).toMatchObject({ bound: true, replaced: { from: STRANGER } });
    expect(readRegistry(layout).roles[ROLE]!.worktree).toBe(`../${APP}/.worktrees/tech`);
    // A record left with no conversation keeps its worktree on the next bind.
    updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, (draft) => {
      draft.roles[ROLE]!.conversations = {};
    });
    const unbound = "00000000-0000-4000-8000-0000000000ed";
    const rebound = await cli(root, other, env(unbound))("join", ROLE);
    expect(rebound.json).toMatchObject({ bound: true });
    expect(readRegistry(layout).roles[ROLE]!.worktree).toBe(`../${APP}/.worktrees/tech`);
  });

  it("propagates a Git failure other than a directory outside any repository", async () => {
    const { base, layout, root } = setup();
    checkout(join(base, APP), ".", "tech");
    const before = readRegistry(layout).roles[ROLE];
    const env = { CLAUDE_CODE_SESSION_ID: STRANGER, PATH: "/nonexistent" };
    const joined = await cli(root, join(base, APP, ".worktrees/tech"), env)("join", ROLE);
    expect(joined).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("git-unavailable"),
    });
    expect(readRegistry(layout).roles[ROLE]).toEqual(before);
  });

  it("carries a monorepo app's subdirectory into the session's linked worktree", async () => {
    const { base, layout, root } = setup();
    // base holds the app at chibis-way-home/ and its linked worktree at .worktrees/tech.
    checkout(base, APP, "tech");
    const joined = await cli(root, join(base, ".worktrees/tech"), env(STRANGER))("join", ROLE);
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(readRegistry(layout).roles[ROLE]!.worktree).toBe(`../.worktrees/tech/${APP}`);
  });
});

describe("handoff ready ADDRESS", () => {
  it("lets another session or the operator recover a role whose source session ended", async () => {
    const { coordinator, layout, operator } = setup();
    await operator("handoff", "open", "codex", KIT, TECH_ROLE);
    const byPeer = await coordinator("handoff", "ready", KIT);
    expect(byPeer.code, byPeer.err).toBe(EXIT_OK);
    expect(byPeer.json).toMatchObject({ duplicate: false });
    expect((await coordinator("handoff", "ready", KIT)).json).toMatchObject({ duplicate: true });
    const byOperator = await operator("handoff", "ready", TECH_ROLE);
    expect(byOperator.code, byOperator.err).toBe(EXIT_OK);
    expect((await operator("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [
        { id: "handoff-h-1-art-kit", role: KIT },
        { id: "handoff-h-1-archies-dog-walks-tech", role: TECH_ROLE },
      ],
    });
    expect((await operator("handoff", "send", "h-1")).code).toBe(EXIT_OK);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const events = store
        .events()
        .filter((event) => event.kind === "handoff.ready" || event.kind === "hold.set");
      // The recovered records land with their handoff and owner, none in quarantine.
      for (const { seq } of events) {
        expect(existsSync(join(storePath(layout), "legacy", "quarantine", `${seq}.json`))).toBe(
          false,
        );
      }
      expect(events.map((event) => [event.kind, event.actor.role, event.payload.role])).toEqual([
        ["handoff.ready", "game-coordinator", KIT],
        ["hold.set", "game-coordinator", KIT],
        ["handoff.ready", "coordination-kit/operator", TECH_ROLE],
        ["hold.set", "coordination-kit/operator", TECH_ROLE],
      ]);
    } finally {
      store.close();
    }
    expect((await operator("handoff", "complete", "h-1")).json).toMatchObject({
      released: [TECH_ROLE, KIT],
    });
  });

  it("refuses a role on another harness than its handoff source", async () => {
    const { layout, operator } = setup();
    await operator("handoff", "open", "codex", KIT);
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
    expect((await operator("handoff", "open", "codex", GAME)).json).toMatchObject({
      handoff: { scope: [`${GAME}/art`, `${GAME}/gameplay`, TECH_ROLE] },
    });
    await operator("handoff", "cancel", "h-1");
    expect((await operator("handoff", "open", "codex")).json).toMatchObject({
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
      const joined = await child("join");
      expect(joined.code, joined.err).toBe(EXIT_OK);
      expect(joined.json).toMatchObject({ bound: false, conversation: ART, role: `${GAME}/art` });
      // eslint-disable-next-line no-await-in-loop
      expect((await child("join", KIT)).err).toBe('{"error":"caller-bound"}\n');
    }
    expect(readRegistry(layout)).toEqual(before);
    const orphan = cli(root, base, {
      CODEX_HOME: join(base, "elsewhere"),
      CODEX_THREAD_ID: CHILD,
      PATH: process.env.PATH,
    });
    expect((await orphan("join")).err).toBe('{"error":"caller-unbound"}\n');
  });
});
