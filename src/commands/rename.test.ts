import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { main } from "../cli.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../core/testFixtures.ts";
import { readRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import { COORDINATOR, GAME, storeFixture, TECH } from "../store/testStore.ts";
import type { Actor } from "../store/types.ts";

const OLD = "game-coordinator";
const NEW = "games-workspace";
const OLD_TECH = `${GAME}/tech`;
const NEW_TECH = `${GAME}/eng`;

function cli(root: string, env: NodeJS.ProcessEnv) {
  return async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      { cwd: root, env, err: (text) => (err += text), out: (text) => (out += text) },
      ["--root", root, ...argv],
    );
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(out) as Record<string, unknown>;
    } catch {
      // Usage text is not JSON.
    }
    return { code, err, json };
  };
}

function setup() {
  const fixture = storeFixture();
  const configFile = join(fixture.root, "coordination-kit.json");
  const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
  writeFileSync(configFile, `${JSON.stringify({ ...config, coordinator: OLD }, null, 2)}\n`);
  const env = (variables: NodeJS.ProcessEnv) => ({ ...variables, PATH: process.env.PATH });
  return {
    ...fixture,
    configFile,
    coordinator: cli(fixture.root, env({ CLAUDE_CODE_SESSION_ID: COORDINATOR })),
    operator: cli(fixture.root, env({})),
    tech: cli(fixture.root, env({ CLAUDE_CODE_SESSION_ID: TECH })),
    append(actor: Actor, events: readonly { kind: string; key: string; payload: object }[]) {
      const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
      try {
        for (const event of events) {
          store.append({ ...event, actor, payload: { ...event.payload } });
        }
      } finally {
        store.close();
      }
    },
    read<T>(body: (store: Store) => T): T {
      const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
      try {
        return body(store);
      } finally {
        store.close();
      }
    },
  };
}

describe("rename", () => {
  it("renames an app in the configuration and registry, and its history follows", async () => {
    const fixture = setup();
    const { append, coordinator, layout, operator, read, root, tech } = fixture;
    expect((await tech("msg", "send", "--to", OLD, "--body", "Ready.")).code).toBe(EXIT_OK);
    expect((await coordinator("question", "open", "--title", "Ship it?")).code).toBe(EXIT_OK);
    append({ nativeId: COORDINATOR, role: OLD }, [
      {
        key: "hold.set:c-1",
        kind: "hold.set",
        payload: { id: "c-1", reason: "Paused", role: OLD, scope: `work:${OLD}:gc-0001` },
      },
      {
        key: `work.started:${OLD}:gc-0001`,
        kind: "work.started",
        payload: { id: "gc-0001", owner: OLD, parent: null, repository: OLD },
      },
    ]);
    mkdirSync(join(layout.handoffsDir, OLD), { recursive: true });
    writeFileSync(join(layout.handoffsDir, OLD, "current.md"), "State.\n");

    const renamed = await coordinator("rename", OLD, NEW);
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(renamed.json).toMatchObject({
      from: OLD,
      kind: "app",
      moved: [{ from: join(layout.handoffsDir, OLD), to: join(layout.handoffsDir, NEW) }],
      registry: { revision: 2 },
      resumed: false,
      roles: [{ from: OLD, to: NEW }],
      to: NEW,
    });
    const config = JSON.parse(readFileSync(fixture.configFile, "utf8"));
    expect(Object.keys(config.apps)).toContain(NEW);
    expect(Object.keys(config.apps)).not.toContain(OLD);
    expect(config).toMatchObject({ coordinator: NEW, renamed: { [OLD]: NEW } });
    const registry = readRegistry(loadLayout(root));
    expect(registry.roles[NEW]?.conversations.claude).toBe(COORDINATOR);
    expect(registry.roles).not.toHaveProperty(OLD);
    expect(existsSync(join(layout.handoffsDir, NEW, "current.md"))).toBe(true);

    // The session keeps its binding under the new name and finds its history there.
    const joined = await coordinator("join");
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({ counts: { inbox: 1, questions: 1 }, role: NEW });
    read((store) => {
      expect(store.index.rows("messages").map((row) => row.to_role)).toEqual([NEW]);
      expect(store.index.rows("questions").map((row) => row.role)).toEqual([NEW]);
      expect(store.index.get("holds", ["c-1"])).toMatchObject({
        role: NEW,
        scope: `work:${NEW}:gc-0001`,
      });
      expect(store.index.get("work", [NEW, "gc-0001"])).toMatchObject({ owner: NEW });
      expect(store.index.get("work", [OLD, "gc-0001"])).toBeUndefined();
      expect(store.event(`work.started:${NEW}:gc-0001`)?.payload.repository).toBe(NEW);
    });
    // The former name addresses nothing and cannot be reused.
    const sent = await operator("msg", "send", "--to", OLD, "--body", "Hello.");
    expect(sent.code).not.toBe(EXIT_OK);
    const reused = await operator("rename", "art-kit", OLD);
    expect(reused).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-target-exists","reason":"${OLD}"}\n`,
    });
  });

  it("renames a role of an app and maps its role-scoped history", async () => {
    const { append, operator, read, root, tech } = setup();
    append({ nativeId: COORDINATOR, role: OLD }, [
      {
        key: "hold.set:t-1",
        kind: "hold.set",
        payload: { id: "t-1", reason: "Wait", role: OLD, scope: `role:${OLD_TECH}` },
      },
    ]);
    expect((await operator("msg", "send", "--to", OLD_TECH, "--body", "Go.")).code).toBe(EXIT_OK);

    const renamed = await operator("rename", OLD_TECH, NEW_TECH);
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(renamed.json).toMatchObject({ kind: "role", roles: [{ from: OLD_TECH, to: NEW_TECH }] });
    const config = JSON.parse(readFileSync(join(root, "coordination-kit.json"), "utf8"));
    expect(config.apps[GAME].roles).toEqual(["art", "gameplay", "eng"]);
    expect(config.apps[GAME].defaultRole).toBe("eng");
    expect(config.renamed).toEqual({ [OLD_TECH]: NEW_TECH });
    expect(readRegistry(loadLayout(root)).roles[NEW_TECH]?.conversations.claude).toBe(TECH);

    const joined = await tech("join");
    expect(joined.json).toMatchObject({ counts: { inbox: 1 }, role: NEW_TECH });
    read((store) => {
      expect(store.index.get("holds", ["t-1"])?.scope).toBe(`role:${NEW_TECH}`);
      expect(store.index.rows("messages").map((row) => row.to_role)).toEqual([NEW_TECH]);
    });
  });

  it("maps a historical app compaction policy to an app ID with an underscore", async () => {
    const { append, operator, read } = setup();
    // Historical: nothing writes compaction policies any more.
    append({ nativeId: null, role: null }, [
      {
        key: "compaction.policy-set:standing",
        kind: "compaction.policy-set",
        payload: {
          approval: "decision:fixture",
          id: "standing",
          issuer: null,
          minAgeDays: 0,
          revision: 1,
          scope: "app:art-kit",
          window: 100,
        },
      },
    ]);
    const renamed = await operator("rename", "art-kit", "art_kit");
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    read((store) => {
      expect(store.index.get("compaction_policies", ["standing"])).toMatchObject({
        scope: "app:art_kit",
        state: "active",
      });
    });
  });

  it("finishes a rename the configuration already records", async () => {
    const { configFile, operator, root } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const { [OLD]: entry, ...apps } = config.apps;
    const recorded = { apps: { ...apps, [NEW]: entry }, coordinator: NEW, renamed: { [OLD]: NEW } };
    writeFileSync(configFile, `${JSON.stringify({ ...config, ...recorded }, null, 2)}\n`);
    const resumed = await operator("rename", OLD, NEW);
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ registry: { revision: 2 }, resumed: true });
    expect(readRegistry(loadLayout(root)).roles).toHaveProperty(NEW);
    expect((await operator("rename", OLD, NEW)).json).toMatchObject({ registry: { revision: 2 } });
  });

  it.each([
    [[OLD, `${GAME}/eng`]],
    [[OLD_TECH, "chibis-way-home/tech"]],
    [[`${GAME}/*`, "other"]],
    [[OLD, OLD]],
    [[OLD]],
  ])("refuses %j as a usage error", async (argv) => {
    const { operator } = setup();
    expect((await operator("rename", ...argv)).code).toBe(EXIT_USAGE);
  });

  it.each([
    [["coordination-kit/operator", "coordination-kit/human"], "rename-reserved"],
    [["nope", "other"], "rename-unknown"],
    [[`${GAME}/nope`, `${GAME}/other`], "rename-unknown"],
    [["art-kit", "game-kit"], "rename-target-exists"],
    [[OLD_TECH, `${GAME}/art`], "rename-target-exists"],
  ])("refuses %j with %s", async (argv, code) => {
    const { operator } = setup();
    const result = await operator("rename", ...argv);
    expect(result.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(result.err).error).toBe(code);
  });

  it("refuses a session of another app and a role in an open handoff", async () => {
    const { operator, tech } = setup();
    const foreign = await tech("rename", "art-kit", "paint-kit");
    expect(foreign).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"rename-not-authorized","reason":"run as the operator or a session of art-kit"}\n',
    });
    expect((await operator("handoff", "open", "codex", OLD_TECH)).code).toBe(EXIT_OK);
    const held = await tech("rename", OLD_TECH, NEW_TECH);
    expect(held).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-handoff-open","reason":"${OLD_TECH}"}\n`,
    });
  });
});
