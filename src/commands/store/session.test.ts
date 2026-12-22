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

import { describe, expect, it } from "vitest";

import { main } from "../../cli.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { makeFixture, TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store } from "../../store/db.ts";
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
    const elsewhere = codex("00000000-0000-4000-8000-0000000000ec");
    expect((await elsewhere("role", "join", "chibis-way-home/tech")).err).toBe(
      '{"error":"role-bound","reason":"take it over with role join --replace"}\n',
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
      err: "replace-other-harness",
      name: "a role on the other harness",
    },
    { address: `${GAME}/gameplay`, err: "session-held: phase held", name: "a held role" },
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
