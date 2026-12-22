import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runningServer } from "../adapters/claude/testFixture.ts";
import { sessionWakeFiles, wakeFilePath, wakeServerPath } from "../adapters/shared/wakeFile.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import * as lock from "../core/files/lock.ts";
import { readRegistry } from "../registry/store.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { Store } from "../store/db.ts";
import { COORDINATOR, GAME, storeFixture, TECH, withStore } from "../store/testStore.ts";
import type { Actor } from "../store/types.ts";
import { cliAt } from "../testCli.ts";

const OLD = "game-coordinator";
const NEW = "games-workspace";
const OLD_TECH = `${GAME}/tech`;
const NEW_TECH = `${GAME}/eng`;

function cli(root: string, env: NodeJS.ProcessEnv) {
  return cliAt(root, root, env);
}

/** `app rename`, or `crew rename` when the first name is APP/CREW. */
function rename(...names: string[]): string[] {
  return [names[0]?.includes("/") === true ? "crew" : "app", "rename", ...names];
}

function setup() {
  const fixture = storeFixture();
  const configFile = join(fixture.root, "coordination-kit.json");
  const env = (variables: NodeJS.ProcessEnv) => ({
    ...variables,
    HOME: "/home/fixture",
    PATH: process.env.PATH,
  });
  return {
    ...fixture,
    configFile,
    coordinator: cli(fixture.root, env({ CLAUDE_CODE_SESSION_ID: COORDINATOR })),
    operator: cli(fixture.root, env({})),
    tech: cli(fixture.root, env({ CLAUDE_CODE_SESSION_ID: TECH })),
    append(actor: Actor, events: readonly { kind: string; key: string; payload: object }[]) {
      withStore(loadLayout(fixture.root), (store) => {
        for (const event of events) {
          store.append({ ...event, actor, payload: { ...event.payload } });
        }
      });
    },
    read<T>(body: (store: Store) => T): T {
      return withStore(loadLayout(fixture.root), body);
    },
  };
}

describe("app rename and crew rename", () => {
  it("renames an app in the configuration and registry, and its history follows", async () => {
    const fixture = setup();
    const { append, coordinator, operator, read, root, tech } = fixture;
    expect((await tech("msg", "send", "--to", OLD, "--body", "Ready.")).code).toBe(EXIT_OK);
    expect((await coordinator("question", "open", "--title", "Ship it?")).code).toBe(EXIT_OK);
    append({ conversation: COORDINATOR, crew: OLD }, [
      {
        key: "hold.set:c-1",
        kind: "hold.set",
        payload: { id: "c-1", reason: "Paused", crew: OLD, scope: `work:${OLD}:gc-0001` },
      },
      {
        key: `work.started:${OLD}:gc-0001`,
        kind: "work.started",
        payload: { id: "gc-0001", owner: OLD, parent: null, repository: OLD },
      },
    ]);
    const renamed = await coordinator(...rename(OLD, NEW));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(renamed.json).toMatchObject({
      from: OLD,
      kind: "app",
      registry: { revision: 2 },
      resumed: false,
      crews: [{ from: OLD, to: NEW }],
      sessions: [{ from: OLD, to: NEW }],
      to: NEW,
    });
    const config = JSON.parse(readFileSync(fixture.configFile, "utf8"));
    expect(Object.keys(config.apps)).toContain(NEW);
    expect(Object.keys(config.apps)).not.toContain(OLD);
    expect(config).not.toHaveProperty("renamed");
    const registry = readRegistry(loadLayout(root));
    expect(registry.sessions.filter(({ crew }) => crew === NEW)).toMatchObject([
      { conversation: COORDINATOR, name: NEW },
    ]);
    expect(registry.sessions.filter(({ crew }) => crew === OLD)).toEqual([]);

    // The session, renamed with its crew's base, keeps its membership and finds its history there.
    const joined = await coordinator("crew", "join");
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({ counts: { inbox: 1, questions: 1 }, crew: NEW });
    read((store) => {
      expect(store.index.rows("messages").map((row) => row.to_crew)).toEqual([NEW]);
      expect(store.index.rows("questions").map(({ crew, session }) => [crew, session])).toEqual([
        [NEW, NEW],
      ]);
      expect(store.index.get("holds", ["c-1"])).toMatchObject({
        crew: NEW,
        scope: `work:${NEW}:gc-0001`,
      });
      expect(store.index.get("work", [NEW, "gc-0001"])).toMatchObject({ owner: NEW });
      expect(store.index.get("work", [OLD, "gc-0001"])).toBeUndefined();
      expect(store.event(`work.started:${NEW}:gc-0001`)?.payload.repository).toBe(NEW);
      expect(store.renameSteps()).toEqual([
        { from: OLD, kind: "app", sessions: [{ from: OLD, to: NEW }], to: NEW },
      ]);
    });
    // The former name addresses nothing and cannot be reused.
    const sent = await operator("msg", "send", "--to", OLD, "--body", "Hello.");
    expect([sent.code, sent.err]).toEqual([EXIT_REFUSED, '{"error":"recipient-unregistered"}\n']);
    const reused = await operator(...rename("art-kit", OLD));
    expect(reused).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-target-exists","reason":"${OLD}"}\n`,
    });
  });

  it("renames a crew of an app and maps its crew-scoped history", async () => {
    const { append, base, layout, operator, read, root, tech } = setup();
    const work = join(base, GAME, "docs", "work");
    mkdirSync(work, { recursive: true });
    const owned = (owner: string) =>
      `---\nid: adw-0001\ntitle: Walk\nstatus: approved\ncrew: ${owner}\n---\n\n` +
      `owner: ${owner} stays in the body.\n`;
    writeFileSync(join(work, "adw-0001.md"), owned(OLD_TECH));
    writeFileSync(join(work, "adw-0002.md"), owned(`${GAME}/art`));
    append({ conversation: COORDINATOR, crew: OLD }, [
      {
        key: "hold.set:t-1",
        kind: "hold.set",
        payload: { id: "t-1", reason: "Wait", crew: OLD, scope: `crew:${OLD_TECH}` },
      },
    ]);
    expect((await operator("msg", "send", "--to", OLD_TECH, "--body", "Go.")).code).toBe(EXIT_OK);
    const alone = await operator("msg", "send", "--session", "archie-tech", "--body", "Only you.");
    expect(alone.code, alone.err).toBe(EXIT_OK);
    append({ conversation: TECH, crew: OLD_TECH }, [
      {
        key: `work.taken:${GAME}:adw-0001:0`,
        kind: "work.taken",
        payload: {
          conversation: TECH,
          harness: "claude",
          id: "adw-0001",
          repository: GAME,
          session: "archie-tech",
        },
      },
    ]);
    mkdirSync(join(layout.varDir, "wake"), { recursive: true });
    const files = sessionWakeFiles(layout, "archie-tech");
    for (const path of files) {
      writeFileSync(path, "{}\n");
    }

    const renamed = await operator(...rename(OLD_TECH, NEW_TECH));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(renamed.json).toMatchObject({
      kind: "crew",
      crews: [{ from: OLD_TECH, to: NEW_TECH }],
      sessions: [{ from: "archie-tech", to: "archie-eng" }],
      workFiles: [{ from: OLD_TECH, path: join(work, "adw-0001.md"), to: NEW_TECH }],
    });
    const config = JSON.parse(readFileSync(join(root, "coordination-kit.json"), "utf8"));
    expect(config.apps[GAME].crews).toEqual(["art", "gameplay", "eng"]);
    expect(config.apps[GAME].defaultCrew).toBe("eng");
    expect(config).not.toHaveProperty("renamed");
    expect(readFileSync(join(work, "adw-0001.md"), "utf8")).toBe(
      owned(OLD_TECH).replace(`crew: ${OLD_TECH}\n---`, `crew: ${NEW_TECH}\n---`),
    );
    expect(readFileSync(join(work, "adw-0002.md"), "utf8")).toBe(owned(`${GAME}/art`));
    expect(
      readRegistry(loadLayout(root)).sessions.find(({ crew }) => crew === NEW_TECH),
    ).toMatchObject({ conversation: TECH, name: "archie-eng" });
    expect(files.filter((path) => existsSync(path))).toEqual([]);

    const joined = await tech("crew", "join");
    expect(joined.json).toMatchObject({
      counts: { inbox: 2 },
      crew: NEW_TECH,
      items: [`${GAME}:adw-0001`],
    });
    read((store) => {
      expect(store.index.get("holds", ["t-1"])?.scope).toBe(`crew:${NEW_TECH}`);
      expect(store.index.rows("messages").map((row) => [row.to_crew, row.session])).toEqual([
        [NEW_TECH, null],
        [NEW_TECH, "archie-eng"],
      ]);
      expect(store.index.get("work", [GAME, "adw-0001"])?.assignee).toBe("archie-eng");
    });
    // The former crew address resolves to nothing.
    const sent = await operator("msg", "send", "--to", OLD_TECH, "--body", "Hello.");
    expect([sent.code, sent.err]).toEqual([EXIT_REFUSED, '{"error":"recipient-unregistered"}\n']);
  });

  it("finishes the registry of a rename the configuration already names", async () => {
    const { configFile, operator, root } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const { [OLD]: entry, ...apps } = config.apps;
    const recorded = { apps: { ...apps, [NEW]: entry } };
    writeFileSync(configFile, `${JSON.stringify({ ...config, ...recorded }, null, 2)}\n`);
    const resumed = await operator(...rename(OLD, NEW));
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ registry: { revision: 2 }, resumed: true });
    expect(readRegistry(loadLayout(root)).sessions.map(({ crew }) => crew)).toContain(NEW);
    expect((await operator(...rename(OLD, NEW))).json).toMatchObject({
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
    expect((await operator(...rename(...argv))).code).toBe(EXIT_USAGE);
  });

  it.each([
    [["coordination-kit/operator", "coordination-kit/human"], "rename-reserved"],
    [["nope", "other"], "rename-unknown"],
    [[`${GAME}/nope`, `${GAME}/other`], "rename-unknown"],
    [["art-kit", "game-kit"], "rename-target-exists"],
    [[OLD_TECH, `${GAME}/art`], "rename-target-exists"],
  ])("refuses %j with %s", async (argv, code) => {
    const { operator } = setup();
    const result = await operator(...rename(...argv));
    expect(result.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(result.err).error).toBe(code);
  });

  it("takes a name that only sent as a declared sender, not one that owned work", async () => {
    const { append, operator } = setup();
    const sent = await operator("msg", "send", "--from", "paint-kit", "--to", OLD, "--body", "Hi.");
    expect(sent.code, sent.err).toBe(EXIT_OK);
    append({ conversation: null, crew: OLD }, [
      {
        key: "work.started:brush-kit:bk-0001",
        kind: "work.started",
        payload: { id: "bk-0001", owner: "brush-kit", parent: null, repository: "brush-kit" },
      },
    ]);
    expect((await operator(...rename("art-kit", "brush-kit"))).err).toBe(
      '{"error":"rename-target-exists","reason":"brush-kit"}\n',
    );
    const renamed = await operator(...rename("art-kit", "paint-kit"));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
  });

  it("refuses a new session name another crew has, or a renamed session that runs", async () => {
    const { configFile, layout, operator } = setup();
    const config = readFileSync(configFile, "utf8");
    registerSessions(layout, [
      { conversation: "00000000-0000-4000-8000-0000000000f7", crew: "art-kit", name: "archie-eng" },
    ]);
    expect((await operator(...rename(OLD_TECH, NEW_TECH))).err).toBe(
      '{"error":"session-name-taken","reason":"archie-eng"}\n',
    );
    await runningServer(layout, "archie-tech");
    expect((await operator(...rename(OLD_TECH, `${GAME}/qa`))).err).toBe(
      '{"error":"session-running","reason":"archie-tech"}\n',
    );
    expect(readFileSync(configFile, "utf8")).toBe(config);
  });

  it("settles a renamed session's outstanding wake, so the next send wakes it under its new name", async () => {
    const { layout, operator, root } = setup();
    await runningServer(layout, "archie-tech");
    const send = async (to: string) =>
      (await operator("msg", "send", "--to", to, "--body", "Ready.")).json?.wake;
    expect(await send(OLD_TECH)).toMatchObject({ status: "accepted" });
    // The session stops with the wake unread; the rename removes its wake file.
    rmSync(wakeServerPath(layout, "archie-tech"));
    expect((await operator(...rename(OLD_TECH, NEW_TECH))).code).toBe(EXIT_OK);
    await runningServer(loadLayout(root), "archie-eng");
    expect(await send(NEW_TECH)).toMatchObject({ status: "accepted" });
    expect(existsSync(wakeFilePath(layout, "archie-eng"))).toBe(true);
  });

  it("lets a session of the app rename any crew of it, and refuses a session of another app", async () => {
    const { tech } = setup();
    const sibling = await tech(...rename(`${GAME}/gameplay`, `${GAME}/play`));
    expect(sibling.code, sibling.err).toBe(EXIT_OK);
    expect(sibling.json).toMatchObject({
      crews: [{ from: `${GAME}/gameplay`, to: `${GAME}/play` }],
    });
    const foreign = await tech(...rename("art-kit", "paint-kit"));
    expect(foreign).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"rename-not-authorized","reason":"run as the operator or a session of art-kit"}\n',
    });
  });
});

describe("rename sequences and races", () => {
  it("points every former name of a renamed app at its latest name", async () => {
    const { append, configFile, operator, read } = setup();
    append({ conversation: null, crew: "art-kit" }, [
      {
        key: "work.started:art-kit:ak-0001",
        kind: "work.started",
        payload: { id: "ak-0001", owner: "art-kit", parent: null, repository: "art-kit" },
      },
    ]);
    expect((await operator(...rename("art-kit", "paint-kit"))).code).toBe(EXIT_OK);
    const second = await operator(...rename("paint-kit", "brush-kit"));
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
    expect((await operator(...rename("brush-kit", "art-kit"))).err).toBe(
      '{"error":"rename-target-exists","reason":"art-kit"}\n',
    );
  });

  it("finishes a rename interrupted after the configuration was written", async () => {
    const { append, configFile, operator, read } = setup();
    append({ conversation: null, crew: "art-kit" }, [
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
    const resumed = await operator(...rename("art-kit", "paint-kit"));
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ resumed: true });
    read((store) => {
      expect(store.index.get("work", ["paint-kit", "ak-0001"])).toMatchObject({
        owner: "paint-kit",
      });
    });
    expect((await operator(...rename("art-kit", "brush-kit"))).err).toBe(
      '{"error":"rename-unknown"}\n',
    );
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
      expect(await operator(...rename("art-kit", "paint-kit"))).toMatchObject({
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
