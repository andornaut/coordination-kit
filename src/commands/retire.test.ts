import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { RpcClient } from "../adapters/codex/rpc.ts";
import { wakeFilePath, wakeServerPath, writeWakeFile } from "../adapters/shared/wakeFile.ts";
import { wakeServerLive, writeWakeServerStatus } from "../adapters/shared/wakeServer.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { type Layout, loadLayout } from "../core/configuration/layout.ts";
import * as durable from "../core/files/durable.ts";
import { TEST_CLOCK, TEST_NOW } from "../core/testFixtures.ts";
import * as registryStore from "../registry/store.ts";
import { readRegistry } from "../registry/store.ts";
import { ART, GAME, GAMEPLAY, storeFixture, TECH, withStore } from "../store/testStore.ts";
import { DetailedStoreError } from "../store/types.ts";
import { cliAt } from "../testCli.ts";
import { CREWS, GAME as SAMPLE, git, IDS, KIT, liveFixture } from "../work/testLive.ts";
import { retireApp } from "./retire.ts";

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
        actor: { conversation: null, crew: "game-coordinator" },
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
    crew: `${GAME}/gameplay`,
    distSha256: "0".repeat(64),
    pid,
    schema: 3,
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

describe("app retire", () => {
  it("removes the app, keeps its history readable and leaves out its work records", async () => {
    const fixture = liveFixture();
    const { root } = fixture;
    const layout = loadLayout(root);
    const coordinator = cli(root, IDS.coordinator);
    const operator = cli(root);
    append(root, [
      ...work(SAMPLE, "sg-0001", CREWS.tech, true),
      ...work("old-kit", "ok-0001", "old-kit", true),
      ...work("old-kit", "ok-0002", "old-kit", false),
    ]);
    const sent = await cli(root, IDS.tech)(
      "msg",
      "send",
      "--to",
      CREWS.coordinator,
      "--body",
      "Done.",
    );
    expect(sent.code, sent.err).toBe(EXIT_OK);
    serve(layout, TECH_SESSION, 1, ["/nonexistent/node", "/nonexistent/cli.js", "wake", "serve"]);
    writeWakeFile(layout, { count: 1, session: TECH_SESSION });
    const closedIds = async () =>
      ((await operator("work", "list", "--state", "closed")).json!.items as { id: string }[]).map(
        ({ id }) => id,
      );
    // An app that is not configured lists only its started, unfinished records.
    expect(await closedIds()).toContain("sg-0001");
    expect(await closedIds()).not.toContain("ok-0001");
    const listed = await operator("work", "list");
    expect(listed.json!.items).toContainEqual(
      expect.objectContaining({ app: "old-kit", id: "ok-0002" }),
    );

    const entry = JSON.parse(readFileSync(layout.configFile, "utf8")).apps[SAMPLE];
    const retired = await coordinator("app", "retire", SAMPLE);
    expect(retired.code, retired.err).toBe(EXIT_OK);
    const wake = wakeFilePath(layout, TECH_SESSION);
    expect(retired.json).toEqual({
      app: SAMPLE,
      config: join(root, "coordination-kit.json"),
      crews: [CREWS.art, CREWS.tech],
      open: [],
      registry: { revision: 2 },
      removed: [wakeServerPath(layout, TECH_SESSION), wake, wake.replace(/\.json$/u, ".lock")],
      schema: 1,
    });
    const configured = JSON.parse(readFileSync(layout.configFile, "utf8"));
    expect(Object.keys(configured.apps)).toEqual([KIT, "game-coordinator"]);
    const registry = readRegistry(loadLayout(root));
    expect(registry.sessions.map(({ crew }) => crew).sort()).toEqual([CREWS.coordinator, KIT]);
    expect(existsSync(wake)).toBe(false);

    const history = await operator("msg", "history");
    expect(history.code, history.err).toBe(EXIT_OK);
    expect(history.out).toContain(CREWS.tech);
    expect(await closedIds()).not.toContain("sg-0001");
    for (const argv of [
      ["crew", "list"],
      ["status"],
      ["work", "list"],
      ["msg", "inbox"],
      ["question", "list"],
      ["hold", "list"],
      ["store", "rebuild"],
      ["store", "prune"],
    ]) {
      // Each command reads what the one before wrote.
      // eslint-disable-next-line no-await-in-loop
      const result = await coordinator(...argv);
      expect([argv, result.code, result.err]).toEqual([argv, EXIT_OK, ""]);
    }
    expect(await operator("msg", "send", "--to", SAMPLE, "--body", "Hello.")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"recipient-unregistered"}\n',
    });
    // The retired app's history stays its own.
    expect(await operator("app", "rename", KIT, SAMPLE)).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"rename-target-exists","reason":"${SAMPLE}"}\n`,
    });
    expect(await operator("app", "retire", SAMPLE)).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"retire-unknown"}\n',
    });

    // The app registers in a second root, then is configured again in the first.
    const second = join(fixture.base, "second");
    mkdirSync(second);
    git(second, "init", "-q", "-b", "main");
    writeFileSync(join(second, ".gitignore"), "/.coordination-kit/\n");
    writeFileSync(
      join(second, "coordination-kit.json"),
      `${JSON.stringify({ apps: { [SAMPLE]: entry, second: { path: "." } }, schema: 3 })}\n`,
    );
    const elsewhere = await cli(second, IDS.tech)("crew", "join", CREWS.tech);
    expect(elsewhere.code, elsewhere.err).toBe(EXIT_OK);
    writeFileSync(
      layout.configFile,
      `${JSON.stringify({ ...configured, apps: { ...configured.apps, [SAMPLE]: entry } }, null, 2)}\n`,
    );
    expect(await closedIds()).toContain("sg-0001");
    const rejoined = await cli(root, IDS.tech)("crew", "join", CREWS.tech);
    expect(rejoined.code, rejoined.err).toBe(EXIT_OK);
    expect((await coordinator("app", "retire", SAMPLE)).code).toBe(EXIT_OK);
  });

  it("replays the app.retired events of earlier releases", async () => {
    const { root } = liveFixture();
    const operator = cli(root);
    append(root, [
      ...work("old-kit", "ok-0001", "old-kit", true),
      {
        key: "app.retired:old-kit:00000000-0000-4000-8000-0000000000f1",
        kind: "app.retired",
        payload: { app: "old-kit", crews: ["old-kit"] },
      },
    ]);
    const rebuilt = await operator("store", "rebuild");
    expect(rebuilt.code, rebuilt.err).toBe(EXIT_OK);
    const closed = await operator("work", "list", "--state", "closed");
    expect(closed.code, closed.err).toBe(EXIT_OK);
    expect(closed.json!.items).toEqual([]);
  });

  it("retires an app under the name an earlier rename gave it", async () => {
    const { root } = liveFixture();
    const operator = cli(root);
    append(root, work(KIT, "sk-0001", KIT, true));
    expect((await operator("app", "rename", KIT, "paint-kit")).code).toBe(EXIT_OK);
    const listed = await operator("work", "list", "--state", "closed");
    expect(listed.json!.items).toMatchObject([{ app: "paint-kit", id: "sk-0001" }]);
    const retired = await operator("app", "retire", "paint-kit");
    expect(retired.code, retired.err).toBe(EXIT_OK);
    expect(retired.json).toMatchObject({ app: "paint-kit", crews: ["paint-kit"] });
    const closed = await operator("work", "list", "--state", "closed");
    expect(closed.code, closed.err).toBe(EXIT_OK);
    expect(closed.json!.items).toEqual([]);
    expect((await operator("app", "rename", KIT, "brush-kit")).err).toBe(
      '{"error":"rename-unknown"}\n',
    );
    expect((await operator("app", "retire", KIT)).err).toBe('{"error":"retire-unknown"}\n');
  });

  it("refuses the app at the root, other sessions and APP/CREW", async () => {
    const { root } = storeFixture();
    const operator = cli(root);
    expect(await operator("app", "retire", "game-coordinator")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"retire-root-app"}\n',
    });
    expect(await operator("app", "retire", "nope")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"retire-unknown"}\n',
    });
    expect((await operator("app", "retire", `${GAME}/tech`)).code).toBe(EXIT_USAGE);
    expect(await cli(root, TECH)("app", "retire", "art-kit")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"crew-not-authorized","reason":"run as the operator or a session of game-coordinator"}\n',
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

describe("app retire with work open", () => {
  const TECH_CREW = `${GAME}/tech`;

  it("prints what the app leaves open, and the operator settles each after it is gone", async () => {
    const { root } = claudeFixture();
    const operator = cli(root);
    append(root, [
      {
        key: "hold.set:c-1",
        kind: "hold.set",
        payload: { crew: "game-coordinator", id: "c-1", reason: "Wait", scope: `app:${GAME}` },
      },
    ]);
    for (const id of ["q-1", "q-2"]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await cli(root, TECH)("question", "open", id, "--title", "Ship?")).code).toBe(
        EXIT_OK,
      );
    }
    const sent = await operator("msg", "send", "--to", TECH_CREW, "--body", "Go.");
    expect(sent.code, sent.err).toBe(EXIT_OK);
    const message = (sent.json!.message as { id: string }).id;
    const retired = await operator("app", "retire", GAME);
    expect(retired.code, retired.err).toBe(EXIT_OK);
    const open = retired.json!.open as { kind: string; id: string; settle: string }[];
    expect(open).toEqual([
      { id: "c-1", kind: "hold", settle: "hold release c-1" },
      { id: "q-1", kind: "question", settle: "question answer q-1, or question cancel q-1" },
      { id: "q-2", kind: "question", settle: "question answer q-2, or question cancel q-2" },
      { id: message, kind: "message", settle: `msg close ${message}` },
    ]);
    for (const argv of [
      ["hold", "release", "c-1"],
      ["question", "answer", "q-1", "--text", "Yes."],
      ["question", "cancel", "q-2", "--reason", "Gone."],
      ["msg", "close", message],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await operator(...argv);
      expect([argv, result.code, result.err]).toEqual([argv, EXIT_OK, ""]);
    }
  });

  it("refuses started work, which work close settles only while the app is configured", async () => {
    const { layout, root } = claudeFixture();
    append(root, [
      ...work(GAME, "adw-0001", TECH_CREW, false),
      ...work("art-kit", "ak-0001", TECH_CREW, false),
      ...work("old-kit", "ok-0001", TECH_CREW, false),
    ]);
    const before = readFileSync(layout.configFile, "utf8");
    const refused = await cli(root)("app", "retire", GAME);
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
      error: "retire-blocked",
    });
    expect(readFileSync(layout.configFile, "utf8")).toBe(before);
  });

  it("refuses while a session of the app runs and changes nothing", async () => {
    const fixture = claudeFixture();
    const { base, layout, root } = fixture;
    const { argv, child } = server(base);
    await started(child);
    serve(layout, "archie-gameplay", child.pid!, argv);
    const before = {
      config: readFileSync(layout.configFile, "utf8"),
      registry: readRegistry(layout),
    };
    const refused = await cli(root)("app", "retire", GAME);
    expect(refused).toMatchObject({ code: EXIT_REFUSED });
    expect(JSON.parse(refused.err)).toEqual({
      app: GAME,
      blockers: [
        { id: "archie-gameplay", kind: "session", settle: "end the session archie-gameplay" },
      ],
      error: "retire-blocked",
      reason: "session archie-gameplay",
    });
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
    const retire = (connect: () => Promise<RpcClient>) =>
      retireApp(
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
        await retire(connect);
      } catch (error) {
        expect(error).toBeInstanceOf(DetailedStoreError);
        return (error as DetailedStoreError).details.blockers;
      }
      throw new Error("not refused");
    };
    expect(await blockers(() => Promise.resolve(client([ART])))).toEqual([
      { id: "archie-art", kind: "session", settle: "end the session archie-art" },
    ]);
    expect(await blockers(() => Promise.reject(new Error("ECONNREFUSED")))).toEqual([
      {
        id: "archie-art",
        kind: "session-unknown",
        settle: "start the Codex app server at CODEX_CONTROL_SOCKET and run this again",
      },
    ]);
    const done = await retire(() => Promise.resolve(client([])));
    expect(done).toMatchObject({ app: GAME, open: [] });
  });
});

describe("wake server liveness", () => {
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

describe("app retire interruptions", () => {
  const crews = [`${GAME}/art`, `${GAME}/gameplay`, `${GAME}/tech`];

  it.each([
    [
      "the wake files",
      () =>
        vi.spyOn(registryStore, "retireRegistry").mockImplementationOnce(() => {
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
  ])("finishes a retirement interrupted after %s", async (_after, interrupt) => {
    const { layout, root } = claudeFixture();
    const operator = cli(root);
    writeWakeFile(layout, { count: 1, session: "archie-tech" });
    const spy = interrupt(layout);
    try {
      expect((await operator("app", "retire", GAME)).code).toBe(EXIT_INVALID);
    } finally {
      spy.mockRestore();
    }
    expect(Object.keys(loadLayout(root).config.apps)).toContain(GAME);
    const finished = await operator("app", "retire", GAME);
    expect(finished.code, finished.err).toBe(EXIT_OK);
    expect(finished.json).toMatchObject({ app: GAME, crews, open: [] });
    expect(Object.keys(loadLayout(root).config.apps)).not.toContain(GAME);
    expect(readRegistry(loadLayout(root)).sessions.map(({ crew }) => crew)).toEqual([
      "game-coordinator",
    ]);
    expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(false);
    expect((await operator("app", "retire", GAME)).err).toBe('{"error":"retire-unknown"}\n');
  });

  it("refuses an invalid registry and leaves the configuration", async () => {
    const { layout, root } = claudeFixture();
    const raw = JSON.parse(readFileSync(layout.configFile, "utf8"));
    delete raw.apps[GAME];
    writeFileSync(layout.configFile, `${JSON.stringify(raw, null, 2)}\n`);
    const before = readFileSync(layout.configFile, "utf8");
    expect(await cli(root)("app", "retire", "art-kit")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("registry.json is invalid"),
    });
    expect(readFileSync(layout.configFile, "utf8")).toBe(before);
  });

  it("retires the sessions of an app removed from the configuration by hand", async () => {
    const { layout, root } = claudeFixture();
    const raw = JSON.parse(readFileSync(layout.configFile, "utf8"));
    delete raw.apps[GAME];
    writeFileSync(layout.configFile, `${JSON.stringify(raw, null, 2)}\n`);
    const retired = await cli(root)("app", "retire", GAME);
    expect(retired.code, retired.err).toBe(EXIT_OK);
    expect(retired.json).toMatchObject({ crews, registry: { revision: 2 } });
    expect(readRegistry(loadLayout(root)).sessions.map(({ crew }) => crew)).toEqual([
      "game-coordinator",
    ]);
  });
});
