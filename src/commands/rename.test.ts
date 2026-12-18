import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { main } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import * as lock from "../core/files/lock.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../registry/store.ts";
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

describe("role rename", () => {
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

    const renamed = await coordinator("role", "rename", OLD, NEW);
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
    expect(config).not.toHaveProperty("renamed");
    const registry = readRegistry(loadLayout(root));
    expect(registry.roles[NEW]?.conversations.claude).toBe(COORDINATOR);
    expect(registry.roles).not.toHaveProperty(OLD);
    expect(existsSync(join(layout.handoffsDir, NEW, "current.md"))).toBe(true);

    // The session keeps its binding under the new name and finds its history there.
    const joined = await coordinator("role", "join");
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
      expect(store.renameSteps()).toEqual([{ from: OLD, kind: "app", to: NEW }]);
    });
    // The former name addresses nothing and cannot be reused.
    const sent = await operator("msg", "send", "--to", OLD, "--body", "Hello.");
    expect([sent.code, sent.err]).toEqual([EXIT_REFUSED, '{"error":"recipient-unregistered"}\n']);
    const reused = await operator("role", "rename", "art-kit", OLD);
    expect(reused).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-target-exists","reason":"${OLD}"}\n`,
    });
  });

  it("renames a role of an app and maps its role-scoped history", async () => {
    const { append, base, operator, read, root, tech } = setup();
    const work = join(base, GAME, "docs", "work");
    mkdirSync(work, { recursive: true });
    const owned = (owner: string) =>
      `---\nid: adw-0001\ntitle: Walk\nstatus: approved\ndesign: tech\nowner: ${owner}\n---\n\n` +
      `owner: ${owner} stays in the body.\n`;
    writeFileSync(join(work, "adw-0001.md"), owned(OLD_TECH));
    writeFileSync(join(work, "adw-0002.md"), owned(`${GAME}/art`));
    append({ nativeId: COORDINATOR, role: OLD }, [
      {
        key: "hold.set:t-1",
        kind: "hold.set",
        payload: { id: "t-1", reason: "Wait", role: OLD, scope: `role:${OLD_TECH}` },
      },
    ]);
    expect((await operator("msg", "send", "--to", OLD_TECH, "--body", "Go.")).code).toBe(EXIT_OK);

    const renamed = await operator("role", "rename", OLD_TECH, NEW_TECH);
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(renamed.json).toMatchObject({
      kind: "role",
      roles: [{ from: OLD_TECH, to: NEW_TECH }],
      workFiles: [{ from: OLD_TECH, path: join(work, "adw-0001.md"), to: NEW_TECH }],
    });
    const config = JSON.parse(readFileSync(join(root, "coordination-kit.json"), "utf8"));
    expect(config.apps[GAME].roles).toEqual(["art", "gameplay", "eng"]);
    expect(config.apps[GAME].defaultRole).toBe("eng");
    expect(config).not.toHaveProperty("renamed");
    expect(readFileSync(join(work, "adw-0001.md"), "utf8")).toBe(
      owned(OLD_TECH).replace(`owner: ${OLD_TECH}\n---`, `owner: ${NEW_TECH}\n---`),
    );
    expect(readFileSync(join(work, "adw-0002.md"), "utf8")).toBe(owned(`${GAME}/art`));
    expect(readRegistry(loadLayout(root)).roles[NEW_TECH]?.conversations.claude).toBe(TECH);

    const joined = await tech("role", "join");
    expect(joined.json).toMatchObject({ counts: { inbox: 1 }, role: NEW_TECH });
    read((store) => {
      expect(store.index.get("holds", ["t-1"])?.scope).toBe(`role:${NEW_TECH}`);
      expect(store.index.rows("messages").map((row) => row.to_role)).toEqual([NEW_TECH]);
    });
    // The former role address resolves to nothing.
    const sent = await operator("msg", "send", "--to", OLD_TECH, "--body", "Hello.");
    expect([sent.code, sent.err]).toEqual([EXIT_REFUSED, '{"error":"recipient-unregistered"}\n']);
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
    const renamed = await operator("role", "rename", "art-kit", "art_kit");
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    read((store) => {
      expect(store.index.get("compaction_policies", ["standing"])).toMatchObject({
        scope: "app:art_kit",
        state: "active",
      });
    });
  });

  it("finishes the registry of a rename the configuration already names", async () => {
    const { configFile, operator, root } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const { [OLD]: entry, ...apps } = config.apps;
    const recorded = { apps: { ...apps, [NEW]: entry } };
    writeFileSync(configFile, `${JSON.stringify({ ...config, ...recorded }, null, 2)}\n`);
    const resumed = await operator("role", "rename", OLD, NEW);
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ registry: { revision: 2 }, resumed: true });
    expect(readRegistry(loadLayout(root)).roles).toHaveProperty(NEW);
    expect((await operator("role", "rename", OLD, NEW)).json).toMatchObject({
      registry: { revision: 2 },
    });
  });

  it.each([
    [[OLD, `${GAME}/eng`]],
    [[OLD_TECH, "chibis-way-home/tech"]],
    [[`${GAME}/*`, "other"]],
    [[OLD, OLD]],
    [[OLD]],
  ])("refuses %j as a usage error", async (argv) => {
    const { operator } = setup();
    expect((await operator("role", "rename", ...argv)).code).toBe(EXIT_USAGE);
  });

  it.each([
    [["coordination-kit/operator", "coordination-kit/human"], "rename-reserved"],
    [["nope", "other"], "rename-unknown"],
    [[`${GAME}/nope`, `${GAME}/other`], "rename-unknown"],
    [["art-kit", "game-kit"], "rename-target-exists"],
    [[OLD_TECH, `${GAME}/art`], "rename-target-exists"],
  ])("refuses %j with %s", async (argv, code) => {
    const { operator } = setup();
    const result = await operator("role", "rename", ...argv);
    expect(result.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(result.err).error).toBe(code);
  });

  it("refuses a session of another app and a role in an open handoff", async () => {
    const { operator, tech } = setup();
    const foreign = await tech("role", "rename", "art-kit", "paint-kit");
    expect(foreign).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"rename-not-authorized","reason":"run as the operator or a session of art-kit"}\n',
    });
    expect((await operator("handoff", "open", "--harness", "codex", OLD_TECH)).code).toBe(EXIT_OK);
    const held = await tech("role", "rename", OLD_TECH, NEW_TECH);
    expect(held).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-handoff-open","reason":"${OLD_TECH}"}\n`,
    });
  });
});

describe("rename sequences and races", () => {
  it("points every former name of a renamed app at its latest name", async () => {
    const { append, configFile, operator, read } = setup();
    append({ nativeId: null, role: "art-kit" }, [
      {
        key: "work.started:art-kit:ak-0001",
        kind: "work.started",
        payload: { id: "ak-0001", owner: "art-kit", parent: null, repository: "art-kit" },
      },
    ]);
    expect((await operator("role", "rename", "art-kit", "paint-kit")).code).toBe(EXIT_OK);
    const second = await operator("role", "rename", "paint-kit", "brush-kit");
    expect(second.code, second.err).toBe(EXIT_OK);
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    expect(config).not.toHaveProperty("renamed");
    expect(Object.keys(config.apps)).toContain("brush-kit");
    read((store) => {
      expect(store.index.get("work", ["brush-kit", "ak-0001"])).toMatchObject({
        owner: "brush-kit",
      });
    });
    // The former names stay reserved.
    expect((await operator("role", "rename", "brush-kit", "art-kit")).err).toBe(
      '{"error":"rename-target-exists","reason":"art-kit"}\n',
    );
  });

  it("finishes a rename interrupted after the configuration was written", async () => {
    const { append, configFile, operator, read } = setup();
    append({ nativeId: null, role: "art-kit" }, [
      {
        key: "work.started:art-kit:ak-0001",
        kind: "work.started",
        payload: { id: "ak-0001", owner: "art-kit", parent: null, repository: "art-kit" },
      },
    ]);
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const { "art-kit": entry, ...apps } = config.apps;
    writeFileSync(
      configFile,
      `${JSON.stringify({ ...config, apps: { ...apps, "paint-kit": entry } }, null, 2)}\n`,
    );
    const resumed = await operator("role", "rename", "art-kit", "paint-kit");
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ resumed: true });
    read((store) => {
      expect(store.index.get("work", ["paint-kit", "ak-0001"])).toMatchObject({
        owner: "paint-kit",
      });
    });
    expect((await operator("role", "rename", "art-kit", "brush-kit")).err).toBe(
      '{"error":"rename-unknown"}\n',
    );
  });

  it("refuses a role in a registry transfer until the transfer is confirmed", async () => {
    const { layout, operator } = setup();
    const draft = {
      checkpoint: ".coordination-kit/handoffs/tech.json",
      from: "claude" as const,
      marker: "transfer-1",
      phase: "accepted" as const,
      roles: [OLD_TECH],
      to: "codex" as const,
    };
    updateRegistry(TEST_CLOCK, layout, 1, (registry) => {
      registry.transfers.push(draft);
    });
    expect(await operator("role", "rename", OLD_TECH, NEW_TECH)).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-handoff-open","reason":"${OLD_TECH}"}\n`,
    });
    updateRegistry(TEST_CLOCK, layout, 2, (registry) => {
      registry.transfers[0] = { ...draft, phase: "active-confirmed" };
    });
    const renamed = await operator("role", "rename", OLD_TECH, NEW_TECH);
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
  });

  it("exits 1 with config-conflict when the configuration changes before the lock", async () => {
    const { configFile, layout, operator } = setup();
    const changed = `${readFileSync(configFile, "utf8")} `;
    const holdLock = lock.holdLock;
    const spy = vi.spyOn(lock, "holdLock").mockImplementation((path, options) => {
      if (path === layout.registryLock) {
        writeFileSync(configFile, changed);
      }
      return holdLock(path, options);
    });
    try {
      expect(await operator("role", "rename", "art-kit", "paint-kit")).toMatchObject({
        code: EXIT_INVALID,
        err: "coordination-kit: config-conflict\n",
      });
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(configFile, "utf8")).toBe(changed);
    expect(readRegistry(loadLayout(layout.root)).revision).toBe(1);
  });
});
