import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runningClient } from "../adapters/claude/testFixture.ts";
import { connectionLive, writeConnection } from "../adapters/shared/connection.ts";
import { connectionPath, sessionWakeFiles, wakeFilePath } from "../adapters/shared/wakeFile.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import * as lock from "../core/files/lock.ts";
import { TEST_CLOCK } from "../core/testFixtures.ts";
import { fakePiRoam } from "../launch/testing/piRoam.ts";
import * as registryStore from "../registry/store.ts";
import { readRegistry } from "../registry/store.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { Store } from "../store/db.ts";
import { COORDINATOR, GAME, storeFixture, TECH, withStore } from "../store/testStore.ts";
import type { Actor } from "../store/types.ts";
import { cliAt } from "../testCli.ts";
import { renameProject } from "./rename.ts";

const OLD = "game-coordinator";
const NEW = "games-workspace";
const OLD_TECH = `${GAME}/tech`;
const NEW_TECH = `${GAME}/eng`;

function cli(root: string, env: NodeJS.ProcessEnv) {
  return cliAt(root, root, env);
}

/** `project rename`, or `role rename` when the first name is PROJECT/ROLE. */
function rename(...names: string[]): string[] {
  return [names[0]?.includes("/") === true ? "role" : "project", "rename", ...names];
}

function setup() {
  const fixture = storeFixture();
  const configFile = join(fixture.root, "coordination-kit.json");
  const env = (variables: NodeJS.ProcessEnv) => ({
    ...variables,
    HOME: "/nonexistent/fixture",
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

describe("project rename and role rename", () => {
  it("renames a project in the configuration and registry, and its history follows", async () => {
    const fixture = setup();
    const { append, coordinator, operator, read, root, tech } = fixture;
    expect((await tech("msg", "send", "--to", OLD, "--body", "Ready.")).code).toBe(EXIT_OK);
    expect((await coordinator("question", "open", "--text", "Ship it?")).code).toBe(EXIT_OK);
    append({ conversation: COORDINATOR, address: OLD }, [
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
      kind: "project",
      registry: { revision: 2 },
      resumed: false,
      roles: [{ from: OLD, to: NEW }],
      sessions: [{ from: OLD, to: NEW }],
      to: NEW,
    });
    const config = JSON.parse(readFileSync(fixture.configFile, "utf8"));
    expect(Object.keys(config.projects)).toContain(NEW);
    expect(Object.keys(config.projects)).not.toContain(OLD);
    expect(config).not.toHaveProperty("renamed");
    const registry = readRegistry(loadLayout(root));
    expect(registry.sessions.filter(({ address }) => address === NEW)).toMatchObject([
      { conversation: COORDINATOR, name: NEW },
    ]);
    expect(registry.sessions.filter(({ address }) => address === OLD)).toEqual([]);

    // The session, renamed with its role's base, keeps its membership and finds its history there.
    const joined = await coordinator("session", "join");
    expect(joined.code, joined.err).toBe(EXIT_OK);
    expect(joined.json).toMatchObject({ counts: { messages: 1, questions: 1 }, address: NEW });
    read((store) => {
      expect(store.index.rows("messages").map((row) => row.to_address)).toEqual([NEW]);
      expect(
        store.index.rows("questions").map(({ address, session }) => [address, session]),
      ).toEqual([[NEW, NEW]]);
      expect(store.index.get("work", [NEW, "gc-0001"])).toMatchObject({ owner: NEW });
      expect(store.index.get("work", [OLD, "gc-0001"])).toBeUndefined();
      expect(store.event(`work.started:${NEW}:gc-0001`)?.payload.repository).toBe(NEW);
      expect(store.renameSteps()).toEqual([
        { from: OLD, kind: "project", sessions: [{ from: OLD, to: NEW }], to: NEW },
      ]);
    });
    // The former name addresses nothing and cannot be reused.
    const sent = await operator("msg", "send", "--to", OLD, "--body", "Hello.");
    expect([sent.code, sent.err]).toEqual([
      EXIT_REFUSED,
      `{"error":"recipient-unknown","reason":"there is no project ${OLD}; session list prints the addresses"}\n`,
    ]);
    const reused = await operator(...rename("art-kit", OLD));
    expect(reused).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"name-taken","reason":"${OLD}"}\n`,
    });
  });

  it("renames the configured coordinator with its project", async () => {
    const { configFile, operator } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    writeFileSync(configFile, JSON.stringify({ ...config, coordinator: OLD }));
    const renamed = await operator(...rename(OLD, NEW));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(JSON.parse(readFileSync(configFile, "utf8")).coordinator).toBe(NEW);
  });

  it.each([
    [GAME, "game", [OLD, "game", "game/tech"]],
    [OLD_TECH, NEW_TECH, [OLD, GAME, NEW_TECH]],
  ])("renames %s to %s in launch.delivery.notify", async (from, to, notify) => {
    const { configFile, operator } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const launch = { delivery: { managed: true, notify: [OLD, GAME, OLD_TECH] } };
    writeFileSync(configFile, JSON.stringify({ ...config, launch }));
    const renamed = await operator(...rename(from, to));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(JSON.parse(readFileSync(configFile, "utf8")).launch).toEqual({
      delivery: { managed: true, notify },
    });
  });

  it.each([
    ["makes a generated short name anew", "game", { from: "game", to: "games" }, "games"],
    ["keeps a short name that the user chose", "mine", null, "mine"],
  ])("%s", async (_name, former, short, now) => {
    const { configFile, operator } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    config.projects[OLD].short = former;
    writeFileSync(configFile, JSON.stringify(config));
    const { err, json } = await operator(...rename(OLD, NEW));
    expect(json, err).toMatchObject({ short });
    expect(JSON.parse(readFileSync(configFile, "utf8")).projects[NEW].short).toBe(now);
  });

  it("names the workspace anew with the project at its root", async () => {
    const { layout, operator, root } = setup();
    registerSessions(layout, [{ address: OLD, conversation: COORDINATOR, harness: "pi-roam" }]);
    expect((await operator(...rename("art-kit", "arts"))).json).toMatchObject({
      next: [],
      warnings: [],
    });
    const { piRoam, roam } = fakePiRoam();
    const context = { clock: TEST_CLOCK, env: { HOME: "/nonexistent" }, layout: loadLayout(root) };
    const renamed = await renameProject(context, OLD, NEW, { piRoam });
    expect(renamed).toMatchObject({
      next: [expect.stringMatching(/ session start$/u)],
      warnings: [],
    });
    const folder = realpathSync(root);
    expect(roam.asked).toEqual([{ folder, from: folder, op: "project", project: NEW }]);
    // A repeat asks again.
    roam.found = false;
    const again = { ...context, layout: loadLayout(root) };
    expect(await renameProject(again, OLD, NEW, { piRoam })).toMatchObject({
      resumed: true,
      warnings: [{ code: "pi-roam-project-not-changed" }],
    });
  });

  it("renames a role of a project and maps its role-scoped history", async () => {
    const { append, base, layout, operator, read, root, tech } = setup();
    const work = join(base, GAME, "docs", "work");
    mkdirSync(work, { recursive: true });
    const owned = (owner: string) =>
      `---\nid: adw-0001\ntitle: Walk\nstatus: approved\nrole: ${owner}\n---\n\n` +
      `owner: ${owner} stays in the body.\n`;
    writeFileSync(join(work, "adw-0001.md"), owned("tech"));
    writeFileSync(join(work, "adw-0002.md"), owned("art"));
    expect((await operator("msg", "send", "--to", OLD_TECH, "--body", "Go.")).code).toBe(EXIT_OK);
    const alone = await operator(
      ...["msg", "send", "--to", OLD_TECH, "--harness", "claude"],
      "--body",
      "Only you.",
    );
    expect(alone.code, alone.err).toBe(EXIT_OK);
    append({ conversation: TECH, address: OLD_TECH }, [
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
    // A connection of an impossible PID proves that nothing runs, not an unknown state.
    writeConnection(layout, {
      address: OLD_TECH,
      client: { cwd: "/", pid: Number.MAX_SAFE_INTEGER, startTime: "1" },
      conversation: TECH,
      id: "gone",
      schema: 1,
      session: "archie-tech",
    });
    expect(connectionLive(layout, "archie-tech")).toBe(false);

    const renamed = await operator(...rename(OLD_TECH, NEW_TECH));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(renamed.json).toMatchObject({
      kind: "role",
      roles: [{ from: OLD_TECH, to: NEW_TECH }],
      sessions: [{ from: "archie-tech", to: "archie-eng" }],
      workFiles: [join(work, "adw-0001.md")],
    });
    const config = JSON.parse(readFileSync(join(root, "coordination-kit.json"), "utf8"));
    expect(config.projects[GAME].roles).toEqual(["art", "gameplay", "eng"]);
    expect(config.projects[GAME].defaultRole).toBe("eng");
    expect(config).not.toHaveProperty("renamed");
    expect(readFileSync(join(work, "adw-0001.md"), "utf8")).toBe(
      owned("tech").replace("role: tech\n---", "role: eng\n---"),
    );
    expect(readFileSync(join(work, "adw-0002.md"), "utf8")).toBe(owned("art"));
    expect(
      readRegistry(loadLayout(root)).sessions.find(({ address }) => address === NEW_TECH),
    ).toMatchObject({ conversation: TECH, name: "archie-eng" });
    expect(files.filter((path) => existsSync(path))).toEqual([]);

    const joined = await tech("session", "join");
    expect(joined.json).toMatchObject({
      counts: { messages: 2 },
      address: NEW_TECH,
      items: [`${GAME}:adw-0001`],
    });
    read((store) => {
      expect(store.index.rows("messages").map((row) => [row.to_address, row.session])).toEqual([
        [NEW_TECH, null],
        [NEW_TECH, "archie-eng"],
      ]);
      expect(store.index.get("work", [GAME, "adw-0001"])?.assignee).toBe("archie-eng");
    });
    // The former address resolves to nothing.
    const sent = await operator("msg", "send", "--to", OLD_TECH, "--body", "Hello.");
    expect([sent.code, sent.err]).toEqual([
      EXIT_REFUSED,
      expect.stringContaining('{"error":"recipient-unknown"'),
    ]);
  });

  it("moves the instructions file with the name, or refuses before it writes", async () => {
    const { configFile, operator, root } = setup();
    const roles = join(root, "docs", "roles");
    const file = (name: string) => join(roles, `${name}.md`);
    mkdirSync(roles, { recursive: true });
    writeFileSync(file(OLD), "Coordinate.\n");
    writeFileSync(file(NEW), "Other.\n");
    const before = readFileSync(configFile, "utf8");
    expect(JSON.parse((await operator(...rename(OLD, NEW))).err).error).toBe(
      "instructions-conflict",
    );
    expect(readFileSync(configFile, "utf8")).toBe(before);

    rmSync(file(NEW));
    const renamed = await operator(...rename(OLD, NEW));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
    expect(renamed.json).toMatchObject({
      commit: [configFile, file(OLD), file(NEW)],
      instructions: { action: "move", from: file(OLD), to: file(NEW) },
    });
    expect(existsSync(file(OLD))).toBe(false);
    expect(readFileSync(file(NEW), "utf8")).toBe("Coordinate.\n");
  });

  it("copies role instructions that a role of another project has too", async () => {
    const { configFile, operator, root } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    config.projects["art-kit"] = {
      ...config.projects["art-kit"],
      defaultRole: "tech",
      roles: ["tech", "qa"],
    };
    writeFileSync(configFile, JSON.stringify(config));
    const file = (name: string) => join(root, "docs", "roles", `${name}.md`);
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(file("tech"), "Build.\n");
    const copied = { action: "copy", from: file("tech"), to: file("eng") };
    expect((await operator(...rename(OLD_TECH, NEW_TECH))).json).toMatchObject({
      commit: [configFile, file("eng")],
      instructions: copied,
    });
    expect(["tech", "eng"].map((name) => readFileSync(file(name), "utf8"))).toEqual([
      "Build.\n",
      "Build.\n",
    ]);
    // A repeat finds the copy.
    expect((await operator(...rename(OLD_TECH, NEW_TECH))).json).toMatchObject({
      instructions: null,
      resumed: true,
    });
  });

  it("finishes the registry of a rename the configuration already names", async () => {
    const { configFile, operator, read, root } = setup();
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const { [OLD]: entry, ...projects } = config.projects;
    const recorded = { projects: { ...projects, [NEW]: entry } };
    writeFileSync(configFile, `${JSON.stringify({ ...config, ...recorded }, null, 2)}\n`);
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(join(root, "docs", "roles", `${OLD}.md`), "Coordinate.\n");
    const resumed = await operator(...rename(OLD, NEW));
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ registry: { revision: 2 }, resumed: true });
    expect(readRegistry(loadLayout(root)).sessions.map(({ address }) => address)).toContain(NEW);
    expect(existsSync(join(root, "docs", "roles", `${NEW}.md`))).toBe(true);
    expect((await operator(...rename(OLD, NEW))).json).toMatchObject({
      registry: { revision: 2 },
    });
    expect(read((store) => store.renameSteps())).toHaveLength(1);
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
    [["coordination-kit/operator", "coordination-kit/human"], "name-reserved"],
    [["nope", "other"], "project-unknown"],
    [[`${GAME}/nope`, `${GAME}/other`], "address-unknown"],
    [["art-kit", "game-kit"], "name-taken"],
    [[OLD_TECH, `${GAME}/art`], "name-taken"],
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
    append({ conversation: null, address: OLD }, [
      {
        key: "work.started:brush-kit:bk-0001",
        kind: "work.started",
        payload: { id: "bk-0001", owner: "brush-kit", parent: null, repository: "brush-kit" },
      },
    ]);
    expect((await operator(...rename("art-kit", "brush-kit"))).err).toBe(
      '{"error":"name-taken","reason":"brush-kit"}\n',
    );
    const renamed = await operator(...rename("art-kit", "paint-kit"));
    expect(renamed.code, renamed.err).toBe(EXIT_OK);
  });

  it("refuses a new session name another role has, or a renamed session that runs", async () => {
    const { configFile, layout, operator } = setup();
    const config = readFileSync(configFile, "utf8");
    registerSessions(layout, [
      {
        conversation: "00000000-0000-4000-8000-0000000000f7",
        address: "art-kit",
        name: "archie-eng",
      },
    ]);
    expect((await operator(...rename(OLD_TECH, NEW_TECH))).err).toBe(
      '{"error":"session-name-taken","reason":"archie-eng"}\n',
    );
    await runningClient(layout, "archie-tech");
    expect((await operator(...rename(OLD_TECH, `${GAME}/qa`))).err).toBe(
      `{"error":"session-running","reason":"stop first with session stop: ${OLD_TECH} (claude)"}\n`,
    );
    expect(readFileSync(configFile, "utf8")).toBe(config);
  });

  it("settles a renamed session's outstanding wake, so the next send wakes it under its new name", async () => {
    const { layout, operator, root } = setup();
    await runningClient(layout, "archie-tech");
    const send = async (to: string) =>
      (await operator("msg", "send", "--to", to, "--body", "Ready.")).json?.wake;
    expect(await send(OLD_TECH)).toMatchObject({ status: "accepted" });
    // The session stops with the wake unread; the rename removes its wake file.
    rmSync(connectionPath(layout, "archie-tech"));
    expect((await operator(...rename(OLD_TECH, NEW_TECH))).code).toBe(EXIT_OK);
    await runningClient(loadLayout(root), "archie-eng");
    expect(await send(NEW_TECH)).toMatchObject({ status: "accepted" });
    expect(existsSync(wakeFilePath(layout, "archie-eng"))).toBe(true);
  });

  it("lets a session of the project rename any role of it, and refuses a session of another project", async () => {
    const { tech } = setup();
    const sibling = await tech(...rename(`${GAME}/gameplay`, `${GAME}/play`));
    expect(sibling.code, sibling.err).toBe(EXIT_OK);
    expect(sibling.json).toMatchObject({
      roles: [{ from: `${GAME}/gameplay`, to: `${GAME}/play` }],
    });
    const foreign = await tech(...rename("art-kit", "paint-kit"));
    expect(foreign).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"caller-unauthorized","reason":"run as the operator or a session of art-kit"}\n',
    });
  });
});

describe("rename sequences and races", () => {
  it("points every former name of a renamed project at its latest name", async () => {
    const { append, configFile, operator, read } = setup();
    append({ conversation: null, address: "art-kit" }, [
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
    expect(Object.keys(config.projects)).toContain("brush-kit");
    read((store) => {
      expect(store.index.get("work", ["brush-kit", "ak-0001"])).toMatchObject({
        owner: "brush-kit",
      });
    });
    // The former names stay reserved.
    expect((await operator(...rename("brush-kit", "art-kit"))).err).toBe(
      '{"error":"name-taken","reason":"art-kit"}\n',
    );
    // That name belongs to paint-kit, so this finishes no interrupted rename.
    expect((await operator(...rename("art-kit", "brush-kit"))).err).toContain("project-unknown");
  });

  it("finishes a rename interrupted after the configuration was written", async () => {
    const { append, configFile, operator, read } = setup();
    append({ conversation: null, address: "art-kit" }, [
      {
        key: "work.started:art-kit:ak-0001",
        kind: "work.started",
        payload: { id: "ak-0001", owner: "art-kit", parent: null, repository: "art-kit" },
      },
    ]);
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const { "art-kit": entry, ...projects } = config.projects;
    writeFileSync(
      configFile,
      `${JSON.stringify({ ...config, projects: { ...projects, "paint-kit": entry } }, null, 2)}\n`,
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
      '{"error":"project-unknown","reason":"there is no project art-kit; session list prints the projects"}\n',
    );
  });

  it.each([
    ["after the configuration", "renameRegistry", "before"],
    ["after the registry", "renameRegistry", "after"],
    ["before the journal", "append", "before"],
    ["after the journal", "append", "after"],
  ] as const)(
    "finishes a rename of a project with a former only role, stopped %s",
    async (_place, write, when) => {
      const { layout, operator, read, root } = setup();
      registerSessions(layout, [
        { address: "art-kit", conversation: "00000000-0000-4000-8000-0000000000f8" },
      ]);
      expect((await operator("msg", "send", "--to", "art-kit", "--body", "Old.")).code).toBe(
        EXIT_OK,
      );
      const added = await operator("role", "add", "art-kit/paint");
      expect(added.code, added.err).toBe(EXIT_OK);
      const stopped = (real: () => void): never => {
        if (when === "after") {
          real();
        }
        throw new Error("stopped");
      };
      const { renameRegistry } = registryStore;
      const { append } = Store.prototype;
      const spy =
        write === "append"
          ? vi.spyOn(Store.prototype, "append").mockImplementation(function (this: Store, event) {
              return stopped(() => append.call(this, event));
            })
          : vi
              .spyOn(registryStore, "renameRegistry")
              .mockImplementation((...args) => stopped(() => renameRegistry(...args)));
      try {
        expect((await operator(...rename("art-kit", "brush-kit"))).err).toContain("stopped");
      } finally {
        spy.mockRestore();
      }
      const resumed = await operator(...rename("art-kit", "brush-kit"));
      expect(resumed.code, resumed.err).toBe(EXIT_OK);
      expect(resumed.json).toMatchObject({ resumed: true });
      read((store) => {
        expect(store.index.rows("messages").map((row) => row.to_address)).toEqual([
          "brush-kit/main",
        ]);
        expect(store.renameSteps().map(({ from, to }) => [from, to])).toEqual([
          ["art-kit", "art-kit/main"],
          ["art-kit", "brush-kit"],
        ]);
      });
      const { sessions } = readRegistry(loadLayout(root));
      expect(sessions.map(({ address }) => address)).toContain("brush-kit/main");
      expect((await operator("session", "list")).code).toBe(EXIT_OK);
    },
  );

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
        err: expect.stringContaining("coordination-kit: game-coordinator: config-conflict: "),
      });
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(configFile, "utf8")).toBe(changed);
    expect(readRegistry(loadLayout(layout.root)).revision).toBe(1);
  });
});
