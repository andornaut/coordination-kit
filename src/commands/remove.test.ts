import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { RpcClient } from "../adapters/codex/rpc.ts";
import { wakeFilePath, wakeServerPath, writeWakeFile } from "../adapters/shared/wakeFile.ts";
import {
  readWakeServerStatus,
  wakeServerLive,
  writeWakeServerStatus,
} from "../adapters/shared/wakeServer.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import * as durable from "../core/files/durable.ts";
import { TEST_CLOCK, TEST_NOW } from "../core/testFixtures.ts";
import * as registryStore from "../registry/store.ts";
import { readRegistry } from "../registry/store.ts";
import { ART, GAME, GAMEPLAY, storeFixture, TECH, withStore } from "../store/testStore.ts";
import { DetailedStoreError } from "../store/types.ts";
import { cliAt, refusalLine } from "../testCli.ts";
import { ADDRESSES, GAME as SAMPLE, git, IDS, KIT, liveFixture } from "../work/testLive.ts";
import { removeProject } from "./remove.ts";

const procRead = vi.hoisted(() => ({ error: null as NodeJS.ErrnoException | null }));

// Inject a /proc read failure while every other filesystem read keeps its real implementation.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: (path: unknown, ...args: unknown[]) => {
      if (procRead.error !== null && String(path).startsWith("/proc/")) {
        throw procRead.error;
      }
      return Reflect.apply(actual.readFileSync, actual, [path, ...args]);
    },
  };
});

function cli(root: string, session?: string) {
  return cliAt(root, root, {
    HOME: "/home/fixture",
    PATH: process.env.PATH,
    ...(session === undefined ? {} : { CLAUDE_CODE_SESSION_ID: session }),
  });
}

function append(root: string, events: readonly { kind: string; key: string; payload: object }[]) {
  withStore(loadLayout(root), (store) => {
    for (const event of events) {
      store.append({
        ...event,
        actor: { conversation: null, address: "game-coordinator" },
        payload: { ...event.payload },
      });
    }
  });
}

function work(repository: string, id: string, owner: string, finished: boolean) {
  const payload = { id, owner, repository };
  return [
    {
      key: `work.started:${repository}:${id}`,
      kind: "work.started",
      payload: { ...payload, parent: null },
    },
    ...(finished
      ? [{ key: `work.finished:${repository}:${id}`, kind: "work.finished", payload }]
      : []),
  ];
}

const TECH_SESSION = "sample-tech";

/** A sleeping Node process run as `node SCRIPT wake serve`, killed when the test ends. */
function server(directory: string) {
  const script = join(directory, "server.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const child = spawn(process.execPath, [script, "wake", "serve"], { stdio: "ignore" });
  onTestFinished(() => {
    child.kill("SIGKILL");
  });
  return { argv: [process.execPath, script, "wake", "serve"], child, script };
}

function serve(layout: Layout, session: string, pid: number, argv: string[]) {
  writeWakeServerStatus(layout, {
    argv,
    conversation: GAMEPLAY,
    address: `${GAME}/gameplay`,
    distSha256: "0".repeat(64),
    pid,
    schema: 4,
    session,
    startedAt: TEST_NOW,
    version: "0.0.0",
  });
}

async function started(child: ReturnType<typeof spawn>) {
  await new Promise<void>((resolve) => {
    child.once("spawn", () => resolve());
  });
}

describe("project remove", () => {
  it("removes the project, keeps its history readable and leaves out its work records", async () => {
    const fixture = liveFixture();
    const { root } = fixture;
    const layout = loadLayout(root);
    const coordinator = cli(root, IDS.coordinator);
    const operator = cli(root);
    append(root, [
      ...work(SAMPLE, "sg-0001", ADDRESSES.tech, true),
      ...work("old-kit", "ok-0001", "old-kit", true),
      ...work("old-kit", "ok-0002", "old-kit", false),
    ]);
    const sent = await cli(root, IDS.tech)(
      "msg",
      "send",
      "--to",
      ADDRESSES.coordinator,
      "--body",
      "Done.",
    );
    expect(sent.code, sent.err).toBe(EXIT_OK);
    serve(layout, TECH_SESSION, 1, ["/nonexistent/node", "/nonexistent/cli.js", "wake", "serve"]);
    writeWakeFile(layout, { count: 1, session: TECH_SESSION });
    const closedIds = async () =>
      (
        (await operator("work", "list", "--all", "--state", "closed")).json!.items as {
          id: string;
        }[]
      ).map(({ id }) => id);
    // A project that is not configured lists only its started, unfinished records.
    expect(await closedIds()).toContain("sg-0001");
    expect(await closedIds()).not.toContain("ok-0001");
    const listed = await operator("work", "list", "--all");
    expect(listed.json!.items).toContainEqual(
      expect.objectContaining({ project: "old-kit", id: "ok-0002" }),
    );

    const entry = JSON.parse(readFileSync(layout.configFile, "utf8")).projects[SAMPLE];
    const removed = await coordinator("project", "remove", SAMPLE);
    expect(removed.code, removed.err).toBe(EXIT_OK);
    const wake = wakeFilePath(layout, TECH_SESSION);
    expect(removed.json).toEqual({
      project: SAMPLE,
      config: join(root, "coordination-kit.json"),
      roles: [ADDRESSES.art, ADDRESSES.tech],
      open: [],
      registry: { revision: 2 },
      removed: [wakeServerPath(layout, TECH_SESSION), wake, wake.replace(/\.json$/u, ".lock")],
      schema: 2,
    });
    const configured = JSON.parse(readFileSync(layout.configFile, "utf8"));
    expect(Object.keys(configured.projects)).toEqual([KIT, "game-coordinator"]);
    const registry = readRegistry(loadLayout(root));
    expect(registry.sessions.map(({ address }) => address).sort()).toEqual([
      ADDRESSES.coordinator,
      KIT,
    ]);
    expect(existsSync(wake)).toBe(false);

    const history = await operator("msg", "history");
    expect(history.code, history.err).toBe(EXIT_OK);
    expect(history.out).toContain(ADDRESSES.tech);
    expect(await closedIds()).not.toContain("sg-0001");
    for (const argv of [
      ["session", "list"],
      ["status"],
      ["work", "list", "--all"],
      ["msg", "list"],
      ["question", "list"],
      ["store", "verify"],
      ["store", "prune"],
    ]) {
      // Each command reads what the one before wrote.
      // eslint-disable-next-line no-await-in-loop
      const result = await coordinator(...argv);
      expect([argv, result.code, result.err]).toEqual([argv, EXIT_OK, ""]);
    }
    expect(await operator("msg", "send", "--to", SAMPLE, "--body", "Hello.")).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining(`"recipient-unknown","reason":"there is no project ${SAMPLE};`),
    });
    // The removed project's history stays its own.
    expect(await operator("project", "rename", KIT, SAMPLE)).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"name-taken","reason":"${SAMPLE}"}\n`,
    });
    expect(await operator("project", "remove", SAMPLE)).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"project-unknown","reason":"there is no project ${SAMPLE}; session list prints the projects"}\n`,
    });

    // The project registers in a second root, then is configured again in the first.
    const second = join(fixture.base, "second");
    mkdirSync(second);
    git(second, "init", "-q", "-b", "main");
    writeFileSync(join(second, ".gitignore"), "/.coordination-kit/\n");
    writeFileSync(
      join(second, "coordination-kit.json"),
      `${JSON.stringify({ projects: { [SAMPLE]: entry, second: { path: "." } }, schema: 4 })}\n`,
    );
    const elsewhere = await cli(second, IDS.tech)("session", "join", ADDRESSES.tech);
    expect(elsewhere.code, elsewhere.err).toBe(EXIT_OK);
    writeFileSync(
      layout.configFile,
      `${JSON.stringify({ ...configured, projects: { ...configured.projects, [SAMPLE]: entry } }, null, 2)}\n`,
    );
    expect(await closedIds()).toContain("sg-0001");
    const rejoined = await cli(root, IDS.tech)("session", "join", ADDRESSES.tech);
    expect(rejoined.code, rejoined.err).toBe(EXIT_OK);
    expect((await coordinator("project", "remove", SAMPLE)).code).toBe(EXIT_OK);
  });

  it("removes a project under the name an earlier rename gave it", async () => {
    const { root } = liveFixture();
    const operator = cli(root);
    append(root, work(KIT, "sk-0001", KIT, true));
    expect((await operator("project", "rename", KIT, "paint-kit")).code).toBe(EXIT_OK);
    const listed = await operator("work", "list", "--all", "--state", "closed");
    expect(listed.json!.items).toMatchObject([{ project: "paint-kit", id: "sk-0001" }]);
    const removed = await operator("project", "remove", "paint-kit");
    expect(removed.code, removed.err).toBe(EXIT_OK);
    expect(removed.json).toMatchObject({ project: "paint-kit", roles: ["paint-kit"] });
    const closed = await operator("work", "list", "--all", "--state", "closed");
    expect(closed.code, closed.err).toBe(EXIT_OK);
    expect(closed.json!.items).toEqual([]);
    expect((await operator("project", "rename", KIT, "brush-kit")).err).toBe(
      `{"error":"project-unknown","reason":"there is no project ${KIT}; session list prints the projects"}\n`,
    );
    expect((await operator("project", "remove", KIT)).err).toBe(
      `{"error":"project-unknown","reason":"there is no project ${KIT}; session list prints the projects"}\n`,
    );
  });

  it("refuses the project at the root, other sessions and PROJECT/ROLE", async () => {
    const { root } = storeFixture();
    const operator = cli(root);
    expect(await operator("project", "remove", "game-coordinator")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("root-project-protected"),
    });
    expect(await operator("project", "remove", "nope")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"project-unknown","reason":"there is no project nope; session list prints the projects"}\n',
    });
    expect((await operator("project", "remove", `${GAME}/tech`)).code).toBe(EXIT_USAGE);
    expect(await cli(root, TECH)("project", "remove", "art-kit")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"caller-unauthorized","reason":"run as the operator or a session of game-coordinator"}\n',
    });
  });
});

/** The fixture with every session on Claude, so no Codex socket is consulted. */
function claudeFixture() {
  return storeFixture((sessions) => {
    for (const session of sessions) {
      session.harness = "claude";
    }
  });
}

describe("project remove with work open", () => {
  const TECH_ADDRESS = `${GAME}/tech`;

  it("prints what the project leaves open, and the operator settles each after it is gone", async () => {
    const { root } = claudeFixture();
    const operator = cli(root);
    for (const id of ["q-1", "q-2"]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await cli(root, TECH)("question", "open", id, "--title", "Ship?")).code).toBe(
        EXIT_OK,
      );
    }
    const sent = await operator("msg", "send", "--to", TECH_ADDRESS, "--body", "Go.");
    expect(sent.code, sent.err).toBe(EXIT_OK);
    const message = (sent.json!.message as { id: string }).id;
    const removed = await operator("project", "remove", GAME);
    expect(removed.code, removed.err).toBe(EXIT_OK);
    const open = removed.json!.open as { kind: string; id: string; settle: string }[];
    expect(open).toEqual([
      { id: "q-1", kind: "question", settle: "question answer q-1, or question cancel q-1" },
      { id: "q-2", kind: "question", settle: "question answer q-2, or question cancel q-2" },
      { id: message, kind: "message", settle: `msg close ${message}` },
    ]);
    for (const argv of [
      ["question", "answer", "q-1", "--text", "Yes."],
      ["question", "cancel", "q-2", "--reason", "Gone."],
      ["msg", "close", message],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await operator(...argv);
      expect([argv, result.code, result.err]).toEqual([argv, EXIT_OK, ""]);
    }
  });

  it("refuses started work, which work close settles only while the project is configured", async () => {
    const { layout, root } = claudeFixture();
    append(root, [
      ...work(GAME, "adw-0001", TECH_ADDRESS, false),
      ...work("art-kit", "ak-0001", TECH_ADDRESS, false),
      ...work("old-kit", "ok-0001", TECH_ADDRESS, false),
    ]);
    const before = readFileSync(layout.configFile, "utf8");
    const refused = await cli(root)("project", "remove", GAME);
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(JSON.parse(refused.err)).toMatchObject({
      blockers: [
        { id: `${GAME}:adw-0001`, kind: "work", settle: `work close ${GAME}:adw-0001` },
        { id: "art-kit:ak-0001", kind: "work", settle: "work close art-kit:ak-0001" },
        {
          id: "old-kit:ok-0001",
          kind: "work",
          settle: "add old-kit to coordination-kit.json again, then work close old-kit:ok-0001",
        },
      ],
      error: "remove-blocked",
    });
    expect(readFileSync(layout.configFile, "utf8")).toBe(before);
  });

  it("refuses while a session of the project runs and changes nothing", async () => {
    const fixture = claudeFixture();
    const { base, layout, root } = fixture;
    const { argv, child } = server(base);
    await started(child);
    serve(layout, "archie-gameplay", child.pid!, argv);
    const before = {
      config: readFileSync(layout.configFile, "utf8"),
      registry: readRegistry(layout),
    };
    const refused = await cli(root)("project", "remove", GAME);
    expect(refused).toMatchObject({ code: EXIT_REFUSED });
    expect(JSON.parse(refused.err)).toEqual({
      project: GAME,
      blockers: [
        {
          id: `${GAME}/gameplay (claude)`,
          kind: "session",
          settle: `session stop ${GAME}/gameplay --harness claude`,
        },
      ],
      error: "remove-blocked",
      reason: `it has a session that runs or may run, or started work: session ${GAME}/gameplay (claude)`,
    });
    expect({
      config: readFileSync(layout.configFile, "utf8"),
      registry: readRegistry(layout),
    }).toEqual(before);
  });

  it("gives generalized recovery advice for an unknown Claude wake state", async () => {
    const { layout, root } = claudeFixture();
    const path = wakeServerPath(layout, "archie-gameplay");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{");
    const before = {
      config: readFileSync(layout.configFile, "utf8"),
      registry: readRegistry(layout),
    };
    const refused = await cli(root)("project", "remove", GAME);
    expect(refused).toMatchObject({ code: EXIT_REFUSED });
    const error = JSON.parse(refused.err);
    expect(error).toMatchObject({ error: "remove-blocked", project: GAME });
    expect(error.blockers).toEqual([
      {
        id: `${GAME}/gameplay (claude)`,
        kind: "session-unknown",
        settle: "restore the session's running-state probe and run this again",
      },
    ]);
    expect({
      config: readFileSync(layout.configFile, "utf8"),
      registry: readRegistry(layout),
    }).toEqual(before);
  });

  it("refuses a loaded Codex thread, and an unanswered socket as unknown", async () => {
    const { layout } = storeFixture();
    const client = (loaded: string[]): RpcClient => ({
      call: (method) =>
        method === "thread/loaded/list"
          ? Promise.resolve({ data: loaded, nextCursor: null })
          : Promise.reject(new Error(`unexpected ${method}`)),
      close() {},
    });
    const remove = (connect: () => Promise<RpcClient>) =>
      removeProject(
        {
          clock: TEST_CLOCK,
          env: { HOME: "/home/fixture", PATH: process.env.PATH },
          layout,
          ports: { connect },
        },
        GAME,
      );
    const blockers = async (connect: () => Promise<RpcClient>) => {
      try {
        await remove(connect);
      } catch (error) {
        expect(error).toBeInstanceOf(DetailedStoreError);
        return (error as DetailedStoreError).details.blockers;
      }
      throw new Error("not refused");
    };
    expect(await blockers(() => Promise.resolve(client([ART])))).toEqual([
      {
        id: `${GAME}/art (codex)`,
        kind: "session",
        settle: `session stop ${GAME}/art --harness codex`,
      },
    ]);
    expect(await blockers(() => Promise.reject(new Error("ECONNREFUSED")))).toEqual([
      {
        id: `${GAME}/art (codex)`,
        kind: "session-unknown",
        settle: "restore the session's running-state probe and run this again",
      },
    ]);
    const done = await remove(() => Promise.resolve(client([])));
    expect(done).toMatchObject({ project: GAME, open: [] });
  });
});

describe("wake server liveness", () => {
  it("distinguishes confirmed absence from a malformed or unreadable status", () => {
    const { layout } = storeFixture();
    expect(wakeServerLive(layout, "archie-art")).toBe(false);
    const malformed = wakeServerPath(layout, "archie-gameplay");
    mkdirSync(dirname(malformed), { recursive: true });
    writeFileSync(malformed, "{");
    expect(wakeServerLive(layout, "archie-gameplay")).toBeNull();
    serve(layout, "archie-gameplay", 0, []);
    expect(wakeServerLive(layout, "archie-gameplay")).toBeNull();
    mkdirSync(wakeServerPath(layout, "archie-tech"), { recursive: true });
    expect(wakeServerLive(layout, "archie-tech")).toBeNull();
  });

  it("treats a dangling status symlink as unknown, not as an absent file", () => {
    const { layout } = storeFixture();
    const session = "archie-gameplay";
    const path = wakeServerPath(layout, session);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync("missing-status-target", path);
    expect(wakeServerLive(layout, session)).toBeNull();
    expect(readWakeServerStatus(layout, session)).toBeNull();
  });

  it("distinguishes a proc read failure from confirmed absence", () => {
    const { base, layout } = storeFixture();
    const session = "archie-gameplay";
    serve(layout, session, process.pid, [
      process.execPath,
      join(base, "server.mjs"),
      "wake",
      "serve",
    ]);
    try {
      procRead.error = Object.assign(new Error("proc read failed"), { code: "EACCES" });
      expect(wakeServerLive(layout, session)).toBeNull();
      procRead.error = Object.assign(new Error("proc entry absent"), { code: "ENOENT" });
      expect(wakeServerLive(layout, session)).toBe(false);
    } finally {
      procRead.error = null;
    }
  });

  it("holds while the recorded server runs and not for a reused PID or after it exits", async () => {
    const { base, layout } = storeFixture();
    const { argv, child } = server(base);
    await started(child);
    const session = "archie-gameplay";
    serve(layout, session, child.pid!, argv);
    expect(wakeServerLive(layout, session)).toBe(true);
    serve(layout, session, child.pid!, [
      process.execPath,
      join(base, "other.mjs"),
      "wake",
      "serve",
    ]);
    expect(wakeServerLive(layout, session)).toBe(false);
    serve(layout, session, child.pid!, [...argv.slice(0, 3), "other"]);
    expect(wakeServerLive(layout, session)).toBe(false);
    serve(layout, session, child.pid!, argv);
    const exited = new Promise((resolve) => {
      child.once("exit", resolve);
    });
    child.kill("SIGKILL");
    await exited;
    expect(wakeServerLive(layout, session)).toBe(false);
  });
});

describe("project remove interruptions", () => {
  const roles = [`${GAME}/art`, `${GAME}/gameplay`, `${GAME}/tech`];

  it.each([
    [
      "the wake files",
      () =>
        vi.spyOn(registryStore, "removeFromRegistry").mockImplementationOnce(() => {
          throw new Error("interrupted");
        }),
    ],
    [
      "the registry",
      (layout: Layout) => {
        const write = durable.writeDurable;
        return vi.spyOn(durable, "writeDurable").mockImplementation((path, ...rest) => {
          if (path === layout.configFile) {
            throw new Error("interrupted");
          }
          return write(path, ...rest);
        });
      },
    ],
  ])("finishes a removal interrupted after %s", async (_after, interrupt) => {
    const { layout, root } = claudeFixture();
    const operator = cli(root);
    writeWakeFile(layout, { count: 1, session: "archie-tech" });
    const spy = interrupt(layout);
    try {
      expect((await operator("project", "remove", GAME)).code).toBe(EXIT_INVALID);
    } finally {
      spy.mockRestore();
    }
    expect(Object.keys(loadLayout(root).config.projects)).toContain(GAME);
    const finished = await operator("project", "remove", GAME);
    expect(finished.code, finished.err).toBe(EXIT_OK);
    expect(finished.json).toMatchObject({ project: GAME, roles, open: [] });
    expect(Object.keys(loadLayout(root).config.projects)).not.toContain(GAME);
    expect(readRegistry(loadLayout(root)).sessions.map(({ address }) => address)).toEqual([
      "game-coordinator",
    ]);
    expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(false);
    expect((await operator("project", "remove", GAME)).err).toBe(
      `{"error":"project-unknown","reason":"there is no project ${GAME}; session list prints the projects"}\n`,
    );
  });

  it("refuses an invalid registry and leaves the configuration", async () => {
    const { layout, root } = claudeFixture();
    const raw = JSON.parse(readFileSync(layout.configFile, "utf8"));
    delete raw.projects[GAME];
    writeFileSync(layout.configFile, `${JSON.stringify(raw, null, 2)}\n`);
    const before = readFileSync(layout.configFile, "utf8");
    expect(await cli(root)("project", "remove", "art-kit")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("registry.json is invalid"),
    });
    expect(readFileSync(layout.configFile, "utf8")).toBe(before);
  });

  it("removes the sessions of a project removed from the configuration by hand", async () => {
    const { layout, root } = claudeFixture();
    const raw = JSON.parse(readFileSync(layout.configFile, "utf8"));
    delete raw.projects[GAME];
    writeFileSync(layout.configFile, `${JSON.stringify(raw, null, 2)}\n`);
    const removed = await cli(root)("project", "remove", GAME);
    expect(removed.code, removed.err).toBe(EXIT_OK);
    expect(removed.json).toMatchObject({ roles, registry: { revision: 2 } });
    expect(readRegistry(loadLayout(root)).sessions.map(({ address }) => address)).toEqual([
      "game-coordinator",
    ]);
  });
});
