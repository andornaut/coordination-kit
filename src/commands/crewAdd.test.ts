import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { runningServer } from "../adapters/claude/testFixture.ts";
import { connectControl } from "../adapters/codex/rpc.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { sessionNamed } from "../registry/crews.ts";
import { readRegistry } from "../registry/store.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { COORDINATOR, GAME, storeFixture, TECH, withStore } from "../store/testStore.ts";
import { cliAt, runCli } from "../testCli.ts";
import { workTake } from "../work/live.ts";
import { IDS, itemOf, KIT, kitFixture, live } from "../work/testLive.ts";

vi.mock("../adapters/codex/rpc.ts", async (original) => ({
  ...(await original<typeof import("../adapters/codex/rpc.ts")>()),
  connectControl: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

const APP = "game-coordinator";
const MAIN = `${APP}/main`;
const REVIEW = `${APP}/review`;
const WORK_KEY = `work.started:${APP}:gc-0001`;

function setup() {
  const fixture = storeFixture();
  const configFile = join(fixture.root, "coordination-kit.json");
  const cli = (variables: NodeJS.ProcessEnv) =>
    cliAt(fixture.root, fixture.root, {
      ...variables,
      HOME: "/home/fixture",
      PATH: process.env.PATH,
    });
  return {
    ...fixture,
    config: () => JSON.parse(readFileSync(configFile, "utf8")),
    configFile,
    coordinator: cli({ CLAUDE_CODE_SESSION_ID: COORDINATOR }),
    operator: cli({}),
    /** Record started work of the app's only crew. */
    startWork() {
      withStore(loadLayout(fixture.root), (store) => {
        store.append({
          actor: { conversation: COORDINATOR, crew: APP },
          key: WORK_KEY,
          kind: "work.started",
          payload: { id: "gc-0001", owner: APP, parent: null, repository: APP },
        });
      });
    },
    tech: cli({ CLAUDE_CODE_SESSION_ID: TECH }),
    work: () =>
      withStore(loadLayout(fixture.root), (store) => ({
        key: store.event(WORK_KEY)?.key,
        row: store.index.get("work", [APP, "gc-0001"]),
      })),
  };
}

describe("crew add", () => {
  it("names the only crew APP/main with its history, while its session runs and takes messages", async () => {
    const { config, coordinator, layout, root, startWork, tech, work } = setup();
    const files = join(root, "docs", "work");
    mkdirSync(files, { recursive: true });
    const file = (crew: string) =>
      `---\nid: gc-0001\ntitle: Plan\nstatus: approved\n${crew}---\n\ncrew: ${APP} in the body.\n`;
    writeFileSync(join(files, "gc-0001.md"), file(""));
    writeFileSync(join(files, "gc-0002.md"), file(`crew: ${APP}\n`));
    writeFileSync(join(files, "gc-0003.md"), "No front matter.\n");
    const send = (to: string) => tech("msg", "send", "--to", to, "--body", `To ${to}.`);
    expect((await send(APP)).code).toBe(EXIT_OK);
    startWork();
    await runningServer(layout, APP);

    const added = await coordinator("crew", "add", REVIEW);
    expect(added.code, added.err).toBe(EXIT_OK);
    expect(added.json).toEqual({
      config: join(root, "coordination-kit.json"),
      crew: REVIEW,
      files: ["main", "review"].map((name) => ({
        action: "create",
        path: join(root, "docs", "crews", `${name}.md`),
      })),
      registry: { revision: 2 },
      renamed: { from: APP, to: MAIN },
      resumed: false,
      schema: 1,
      workFiles: [
        { from: APP, path: join(files, "gc-0002.md"), to: MAIN },
        { from: APP, path: join(files, "gc-0001.md"), to: MAIN },
      ],
    });
    expect(config().apps[APP]).toEqual({
      crews: ["main", "review"],
      defaultCrew: "main",
      path: ".",
      short: "coord",
    });
    for (const name of ["gc-0001.md", "gc-0002.md"]) {
      expect(readFileSync(join(files, name), "utf8")).toBe(file(`crew: ${MAIN}\n`));
    }
    expect(readFileSync(join(files, "gc-0003.md"), "utf8")).toBe("No front matter.\n");
    expect(readRegistry(loadLayout(root)).sessions.find(({ name }) => name === APP)).toMatchObject({
      conversation: COORDINATOR,
      crew: MAIN,
    });
    // The app ID and the work ID stay: only the owner follows.
    expect(work()).toMatchObject({ key: WORK_KEY, row: { owner: MAIN, repository: APP } });

    // The joined session takes what was sent before, and is woken for what is sent after.
    for (const [to, status] of [
      [APP, "accepted"],
      [MAIN, "coalesced"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect((await send(to)).json).toMatchObject({ message: { to: MAIN }, wake: { status } });
    }
    expect((await coordinator("msg", "inbox")).json).toMatchObject({
      messages: [
        { body: `To ${APP}.`, to: MAIN },
        { body: `To ${APP}.`, to: MAIN },
        { body: `To ${MAIN}.`, to: MAIN },
      ],
    });
    expect((await coordinator("crew", "add", REVIEW)).err).toBe(
      `{"error":"crew-exists","reason":"${REVIEW}"}\n`,
    );
  });

  it("keeps the work verbs working before the work files are committed", async () => {
    const fixture = kitFixture();
    const operator = cliAt(fixture.root, fixture.root, {
      HOME: "/home/fixture",
      PATH: process.env.PATH,
    });
    const added = await operator("crew", "add", `${KIT}/review`);
    expect(added.code, added.err).toBe(EXIT_OK);
    // The committed work file names no crew; the add wrote one in the working tree only.
    expect(added.json).toMatchObject({
      workFiles: expect.arrayContaining([
        { from: KIT, path: join(fixture.kit, "docs/work/sk-0001.md"), to: `${KIT}/main` },
      ]),
    });
    const kit = live(fixture, IDS.kit);
    expect(await workTake(kit, itemOf(kit, KIT, "sk-0001"))).toMatchObject({
      owner: `${KIT}/main`,
      record: { owner: `${KIT}/main`, repository: KIT, state: "started" },
    });
  });

  it("rebinds a Codex session whose threads are at the workspace root after the add", async () => {
    const { base, layout, operator, root } = setup();
    const [from, to] = [
      "00000000-0000-4000-8000-0000000000e1",
      "00000000-0000-4000-8000-0000000000e2",
    ];
    mkdirSync(join(base, "game-kit"));
    registerSessions(layout, [{ conversation: from, crew: "game-kit", harness: "codex" }]);
    expect((await operator("crew", "add", "game-kit/review")).code).toBe(EXIT_OK);
    const thread = {
      cwd: root,
      name: null,
      parentThreadId: null,
      projectId: null,
      source: "cli",
      status: { type: "idle" },
    };
    const call = vi.fn(async (method: string, params: unknown) =>
      method === "thread/read"
        ? { thread: { ...thread, id: (params as { threadId: string }).threadId } }
        : { data: [to], nextCursor: null },
    );
    vi.mocked(connectControl).mockResolvedValueOnce({ call, close: vi.fn() });
    const rebound = await cliAt(root, root, {
      CODEX_CONTROL_SOCKET: "/fixture/control.sock",
      PATH: process.env.PATH,
    })("session", "rebind", "game-kit", "--from", from, "--to", to);
    expect(rebound.code, rebound.err).toBe(EXIT_OK);
    expect(sessionNamed(readRegistry(loadLayout(root)), "game-kit")).toMatchObject({
      conversation: to,
      crew: "game-kit/main",
    });
  });

  it("prints what the add changed and the next steps", async () => {
    const { configFile, root } = setup();
    const env = { HOME: "/home/fixture", PATH: process.env.PATH };
    expect((await runCli(root, env, ["--root", root, "crew", "add", REVIEW])).out).toBe(
      `Added crew ${REVIEW}\nCrew ${APP} is now ${MAIN}; its sessions keep their names\n` +
        `Created ${join(root, "docs/crews/main.md")}\nCreated ${join(root, "docs/crews/review.md")}\n` +
        `Next: init, for AGENTS.md\nNext: commit ${configFile}\n`,
    );
  });

  it("gives crews without instructions a file in the app's checkout, and keeps what is there", async () => {
    const { base, config, operator } = setup();
    const crews = join(base, "game-kit", "docs", "crews");
    mkdirSync(crews, { recursive: true });
    writeFileSync(join(crews, "main.md"), "Plan.\n");
    const file = (name: string) => join(crews, `${name}.md`);
    const first = await operator("crew", "add", "game-kit/review");
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({ files: [{ action: "create", path: file("review") }] });
    expect(config().apps["game-kit"].instructionsRoot).toBe("../game-kit/docs/crews");
    expect(readFileSync(file("main"), "utf8")).toBe("Plan.\n");
    expect(readFileSync(file("review"), "utf8")).toMatch(/^# game-kit\/review\n/u);
    expect((await operator("crew", "add", "game-kit/qa")).json).toMatchObject({
      files: [{ action: "create", path: file("qa") }],
    });
  });

  it("leaves the instructions root of an app that has instructions of its own", async () => {
    const { base, config, operator, root } = setup();
    mkdirSync(join(base, "game-kit"));
    mkdirSync(join(root, "docs", "crews"), { recursive: true });
    writeFileSync(join(root, "docs", "crews", "game-kit.md"), "Rules.\n");
    const added = await operator("crew", "add", "game-kit/review");
    expect(added.json).toMatchObject({
      files: ["main", "review"].map((name) => ({ path: join(root, `docs/crews/${name}.md`) })),
    });
    expect(config().apps["game-kit"]).not.toHaveProperty("instructionsRoot");
  });

  it("appends a crew to an app with several, for a session of the app only", async () => {
    const { config, operator, root, tech } = setup();
    const added = await tech("crew", "add", `${GAME}/qa`);
    expect(added.code, added.err).toBe(EXIT_OK);
    expect(added.json).toMatchObject({ crew: `${GAME}/qa`, registry: null, renamed: null });
    expect(config().apps[GAME]).toMatchObject({
      crews: ["art", "gameplay", "tech", "qa"],
      defaultCrew: "tech",
    });
    expect(readRegistry(loadLayout(root)).revision).toBe(1);
    expect((await operator("msg", "send", "--to", `${GAME}/qa`, "--body", "Hello.")).code).toBe(
      EXIT_OK,
    );
    expect((await tech("crew", "add", "art-kit/review")).err).toBe(
      '{"error":"caller-unauthorized","reason":"crew add is not authorized: run as the operator ' +
        'or a session of art-kit"}\n',
    );
  });

  it.each([
    [`${APP}/main`, `the only crew of ${APP} becomes ${MAIN}; choose another name`],
    [`${GAME}/tech`, `${GAME}/tech`],
  ])("refuses %s with crew-exists", async (crew, reason) => {
    const { configFile, operator } = setup();
    const before = readFileSync(configFile, "utf8");
    const result = await operator("crew", "add", crew);
    expect([result.code, JSON.parse(result.err)]).toEqual([
      EXIT_REFUSED,
      { error: "crew-exists", reason },
    ]);
    expect(readFileSync(configFile, "utf8")).toBe(before);
  });

  it("refuses a crew of an app configured with main and no history, and writes nothing", async () => {
    const { base, config, configFile, layout, operator } = setup();
    const files = join(base, "game-kit", "docs", "work");
    mkdirSync(files, { recursive: true });
    const workFile = "---\nid: gk-0001\ntitle: Plan\nstatus: approved\n---\n";
    writeFileSync(join(files, "gk-0001.md"), workFile);
    const written = config();
    written.apps["game-kit"] = {
      ...written.apps["game-kit"],
      crews: ["main", "review"],
      defaultCrew: "main",
    };
    writeFileSync(configFile, `${JSON.stringify(written, null, 2)}\n`);
    const before = [configFile, layout.registryFile].map((path) => readFileSync(path, "utf8"));
    expect((await operator("crew", "add", "game-kit/review")).err).toBe(
      '{"error":"crew-exists","reason":"game-kit/review"}\n',
    );
    expect([configFile, layout.registryFile].map((path) => readFileSync(path, "utf8"))).toEqual(
      before,
    );
    expect(readFileSync(join(files, "gk-0001.md"), "utf8")).toBe(workFile);
  });

  it("refuses while APP/main has history of its own", async () => {
    const { layout, operator } = setup();
    withStore(layout, (store) => {
      store.append({
        actor: { conversation: null, crew: MAIN },
        key: `work.started:${APP}:gc-0002`,
        kind: "work.started",
        payload: { id: "gc-0002", owner: MAIN, parent: null, repository: APP },
      });
    });
    expect((await operator("crew", "add", REVIEW)).err).toBe(
      `{"error":"name-taken","reason":"${MAIN}"}\n`,
    );
  });

  it("refuses an unknown app, and an app without a crew name as a usage error", async () => {
    const { operator } = setup();
    expect((await operator("crew", "add", "nope/review")).err).toBe(
      '{"error":"app-unknown","reason":"nope"}\n',
    );
    expect((await operator("crew", "add", APP)).code).toBe(EXIT_USAGE);
  });

  it("finishes an add interrupted after the configuration was written", async () => {
    const { config, configFile, coordinator, operator, root, startWork, work } = setup();
    expect((await coordinator("question", "open", "--title", "Ship it?")).code).toBe(EXIT_OK);
    startWork();
    const written = config();
    written.apps[APP] = { ...written.apps[APP], crews: ["main", "review"], defaultCrew: "main" };
    writeFileSync(configFile, `${JSON.stringify(written, null, 2)}\n`);
    const resumed = await operator("crew", "add", REVIEW);
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ registry: { revision: 2 }, resumed: true });
    expect(readRegistry(loadLayout(root)).sessions.find(({ name }) => name === APP)?.crew).toBe(
      MAIN,
    );
    expect(work()).toMatchObject({ key: WORK_KEY, row: { owner: MAIN } });
    expect((await coordinator("question", "list")).json).toMatchObject({
      questions: [{ crew: MAIN, title: "Ship it?" }],
    });
    expect((await operator("crew", "add", REVIEW)).err).toBe(
      `{"error":"crew-exists","reason":"${REVIEW}"}\n`,
    );
  });
});
