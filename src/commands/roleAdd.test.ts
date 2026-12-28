import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { runningClient } from "../adapters/claude/testFixture.ts";
import { connectControl } from "../adapters/codex/rpc.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CLOCK } from "../core/testFixtures.ts";
import { sessionNamed } from "../registry/sessions.ts";
import { readRegistry, renameRegistry, writtenRegistry } from "../registry/store.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { storeSessionRebind } from "../store/sessions/rebind.ts";
import { COORDINATOR, GAME, storeFixture, TECH, withStore } from "../store/testStore.ts";
import { cliAt, runCli } from "../testCli.ts";
import { workTake } from "../work/live.ts";
import { IDS, itemOf, KIT, kitFixture, live } from "../work/testLive.ts";

vi.mock("../adapters/codex/rpc.ts", async (original) => ({
  ...(await original<typeof import("../adapters/codex/rpc.ts")>()),
  connectControl: vi.fn(),
}));
beforeEach(() => vi.resetAllMocks());

const PROJECT = "game-coordinator";
const MAIN = `${PROJECT}/main`;
const REVIEW = `${PROJECT}/review`;
const WORK_KEY = `work.started:${PROJECT}:gc-0001`;

function setup() {
  const fixture = storeFixture();
  const configFile = join(fixture.root, "coordination-kit.json");
  const cli = (variables: NodeJS.ProcessEnv) =>
    cliAt(fixture.root, fixture.root, {
      ...variables,
      HOME: "/nonexistent/fixture",
      PATH: process.env.PATH,
    });
  return {
    ...fixture,
    config: () => JSON.parse(readFileSync(configFile, "utf8")),
    configFile,
    coordinator: cli({ CLAUDE_CODE_SESSION_ID: COORDINATOR }),
    operator: cli({}),
    /** Record started work of the project's only role. */
    startWork() {
      withStore(loadLayout(fixture.root), (store) => {
        store.append({
          actor: { conversation: COORDINATOR, address: PROJECT },
          key: WORK_KEY,
          kind: "work.started",
          payload: { id: "gc-0001", owner: PROJECT, parent: null, repository: PROJECT },
        });
      });
    },
    tech: cli({ CLAUDE_CODE_SESSION_ID: TECH }),
    work: () =>
      withStore(loadLayout(fixture.root), (store) => ({
        key: store.event(WORK_KEY)?.key,
        row: store.index.get("work", [PROJECT, "gc-0001"]),
      })),
  };
}

describe("role add", () => {
  it("names the only role PROJECT/main with its history, while its session runs and takes messages", async () => {
    const { config, coordinator, layout, root, startWork, tech, work } = setup();
    const send = (to: string) => tech("msg", "send", "--to", to, "--body", `To ${to}.`);
    expect((await send(PROJECT)).code).toBe(EXIT_OK);
    startWork();
    await runningClient(layout, PROJECT);

    const added = await coordinator("role", "add", REVIEW);
    expect(added.code, added.err).toBe(EXIT_OK);
    expect(added.json).toEqual({
      workspace: root,
      config: join(root, "coordination-kit.json"),
      address: REVIEW,
      commit: [
        join(root, "coordination-kit.json"),
        ...["main", "review"].map((name) => join(root, "docs", "roles", `${name}.md`)),
      ],
      files: [
        ...["main", "review"].map((name) => ({
          action: "create",
          path: join(root, "docs", "roles", `${name}.md`),
        })),
      ],
      next: [`coordination-kit --workspace ${root} session start ${REVIEW} --harness HARNESS`],
      registry: { revision: 2 },
      renamed: { from: PROJECT, to: MAIN },
      resumed: false,
      schema: 2,
    });
    expect(config().projects[PROJECT]).toEqual({
      roles: ["main", "review"],
      defaultRole: "main",
      path: ".",
      short: "coord",
    });
    expect(
      readRegistry(loadLayout(root)).sessions.find(({ name }) => name === PROJECT),
    ).toMatchObject({
      conversation: COORDINATOR,
      address: MAIN,
    });
    // The project ID and the work ID stay: only the owner follows.
    expect(work()).toMatchObject({ key: WORK_KEY, row: { owner: MAIN, repository: PROJECT } });

    // The joined session takes what was sent before, and is woken for what is sent after.
    for (const [to, status] of [
      [PROJECT, "accepted"],
      [MAIN, "coalesced"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect((await send(to)).json).toMatchObject({ message: { to: MAIN }, wake: { status } });
    }
    expect((await coordinator("msg", "list")).json).toMatchObject({
      messages: [
        { body: `To ${PROJECT}.`, to: MAIN },
        { body: `To ${PROJECT}.`, to: MAIN },
        { body: `To ${MAIN}.`, to: MAIN },
      ],
    });
    expect((await coordinator("role", "add", REVIEW)).err).toBe(
      `{"error":"role-exists","reason":"${REVIEW}"}\n`,
    );
  });

  it("gives a work file without a role to the former only role", async () => {
    const fixture = kitFixture();
    const operator = cliAt(fixture.root, fixture.root, {
      HOME: "/nonexistent/fixture",
      PATH: process.env.PATH,
    });
    const added = await operator("role", "add", `${KIT}/review`);
    expect(added.code, added.err).toBe(EXIT_OK);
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
    registerSessions(layout, [{ conversation: from, address: "game-kit", harness: "codex" }]);
    expect((await operator("role", "add", "game-kit/review")).code).toBe(EXIT_OK);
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
    await storeSessionRebind(
      {
        clock: TEST_CLOCK,
        env: { CODEX_CONTROL_SOCKET: "/fixture/control.sock", PATH: process.env.PATH },
        layout: loadLayout(root),
      },
      { from, name: "game-kit", to, version: "1.0.0" },
    );
    expect(sessionNamed(readRegistry(loadLayout(root)), "game-kit")).toMatchObject({
      conversation: to,
      address: "game-kit/main",
    });
  });

  it("prints what the add changed and the next steps", async () => {
    const { configFile, root } = setup();
    const [main, review] = ["main", "review"].map((name) => join(root, `docs/roles/${name}.md`));
    const env = { HOME: "/nonexistent/fixture", PATH: process.env.PATH };
    expect((await runCli(root, env, ["--workspace", root, "role", "add", REVIEW])).out).toBe(
      `Added role ${REVIEW}\nRole ${PROJECT} is now ${MAIN}\n` +
        `Created ${main}\nCreated ${review}\n` +
        `Next: commit ${configFile}, ${main} and ${review}, then run:\n` +
        `    coordination-kit --workspace ${root} session start ${REVIEW} --harness HARNESS\n`,
    );
  });

  it("gives roles without instructions a file in the project's checkout, and keeps what is there", async () => {
    const { base, config, configFile, operator } = setup();
    const roles = join(base, "game-kit", "docs", "roles");
    mkdirSync(roles, { recursive: true });
    writeFileSync(join(roles, "main.md"), "Plan.\n");
    const file = (name: string) => join(roles, `${name}.md`);
    const first = await operator("role", "add", "game-kit/review");
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({ commit: [configFile, file("review")] });
    expect(config().projects["game-kit"].instructionsRoot).toBe("../game-kit/docs/roles");
    expect(readFileSync(file("main"), "utf8")).toBe("Plan.\n");
    expect(readFileSync(file("review"), "utf8")).toMatch(/^# game-kit\/review\n/u);
    expect((await operator("role", "add", "game-kit/qa")).json).toMatchObject({
      commit: [configFile, file("qa")],
    });
  });

  it("leaves the instructions root of a project that has instructions of its own", async () => {
    const { base, config, configFile, operator, root } = setup();
    mkdirSync(join(base, "game-kit"));
    mkdirSync(join(root, "docs", "roles"), { recursive: true });
    writeFileSync(join(root, "docs", "roles", "game-kit.md"), "Rules.\n");
    const added = await operator("role", "add", "game-kit/review");
    expect(added.json).toMatchObject({
      commit: [
        configFile,
        ...["main", "review"].map((name) => join(root, `docs/roles/${name}.md`)),
      ],
    });
    expect(config().projects["game-kit"]).not.toHaveProperty("instructionsRoot");
  });

  it("appends a role to a project with several, for a session of the project only", async () => {
    const { config, operator, root, tech } = setup();
    const added = await tech("role", "add", `${GAME}/qa`);
    expect(added.code, added.err).toBe(EXIT_OK);
    expect(added.json).toMatchObject({ address: `${GAME}/qa`, registry: null, renamed: null });
    expect(config().projects[GAME]).toMatchObject({
      roles: ["art", "gameplay", "tech", "qa"],
      defaultRole: "tech",
    });
    expect(readRegistry(loadLayout(root)).revision).toBe(1);
    expect((await operator("msg", "send", "--to", `${GAME}/qa`, "--body", "Hello.")).code).toBe(
      EXIT_OK,
    );
    expect((await tech("role", "add", "art-kit/review")).err).toBe(
      '{"error":"caller-unauthorized","reason":"role add is not authorized: run as the operator ' +
        'or a session of art-kit"}\n',
    );
  });

  it.each([
    [`${PROJECT}/main`, `the only role of ${PROJECT} becomes ${MAIN}; choose another name`],
    [`${GAME}/tech`, `${GAME}/tech`],
  ])("refuses %s with role-exists", async (address, reason) => {
    const { configFile, operator } = setup();
    const before = readFileSync(configFile, "utf8");
    const result = await operator("role", "add", address);
    expect([result.code, JSON.parse(result.err)]).toEqual([
      EXIT_REFUSED,
      { error: "role-exists", reason },
    ]);
    expect(readFileSync(configFile, "utf8")).toBe(before);
  });

  it("refuses a role of a project configured with main and no history, and writes nothing", async () => {
    const { base, config, configFile, layout, operator } = setup();
    const files = join(base, "game-kit", "docs", "work");
    mkdirSync(files, { recursive: true });
    const workFile = "---\nid: gk-0001\ntitle: Plan\nstatus: approved\n---\n";
    writeFileSync(join(files, "gk-0001.md"), workFile);
    const written = config();
    written.projects["game-kit"] = {
      ...written.projects["game-kit"],
      roles: ["main", "review"],
      defaultRole: "main",
    };
    writeFileSync(configFile, `${JSON.stringify(written, null, 2)}\n`);
    const before = [configFile, layout.registryFile].map((path) => readFileSync(path, "utf8"));
    expect((await operator("role", "add", "game-kit/review")).err).toBe(
      '{"error":"role-exists","reason":"game-kit/review"}\n',
    );
    expect([configFile, layout.registryFile].map((path) => readFileSync(path, "utf8"))).toEqual(
      before,
    );
    expect(readFileSync(join(files, "gk-0001.md"), "utf8")).toBe(workFile);
  });

  it("refuses while PROJECT/main has history of its own", async () => {
    const { layout, operator } = setup();
    withStore(layout, (store) => {
      store.append({
        actor: { conversation: null, address: MAIN },
        key: `work.started:${PROJECT}:gc-0002`,
        kind: "work.started",
        payload: { id: "gc-0002", owner: MAIN, parent: null, repository: PROJECT },
      });
    });
    expect((await operator("role", "add", REVIEW)).err).toBe(
      `{"error":"name-taken","reason":"${MAIN}"}\n`,
    );
  });

  it("refuses an unknown project, and a project without a role name as a usage error", async () => {
    const { operator } = setup();
    expect((await operator("role", "add", "nope/review")).err).toBe(
      '{"error":"project-unknown","reason":"there is no project nope; session list prints the projects"}\n',
    );
    expect((await operator("role", "add", PROJECT)).code).toBe(EXIT_USAGE);
  });

  it("finishes an add interrupted after the configuration was written", async () => {
    const { config, configFile, coordinator, operator, root, startWork, work } = setup();
    expect((await coordinator("question", "open", "--title", "Ship it?")).code).toBe(EXIT_OK);
    startWork();
    const written = config();
    written.projects[PROJECT] = {
      ...written.projects[PROJECT],
      roles: ["main", "review"],
      defaultRole: "main",
    };
    writeFileSync(configFile, `${JSON.stringify(written, null, 2)}\n`);
    const resumed = await operator("role", "add", REVIEW);
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({ registry: { revision: 2 }, resumed: true });
    expect(
      readRegistry(loadLayout(root)).sessions.find(({ name }) => name === PROJECT)?.address,
    ).toBe(MAIN);
    expect(work()).toMatchObject({ key: WORK_KEY, row: { owner: MAIN } });
    expect((await coordinator("question", "list")).json).toMatchObject({
      questions: [{ address: MAIN, title: "Ship it?" }],
    });
    expect((await operator("role", "add", REVIEW)).err).toBe(
      `{"error":"role-exists","reason":"${REVIEW}"}\n`,
    );
  });

  it("finishes a resumed add with only a registry session under the project address", async () => {
    const { config, configFile, layout, operator, root } = setup();
    const written = config();
    written.projects[PROJECT] = {
      ...written.projects[PROJECT],
      roles: ["main", "review"],
      defaultRole: "main",
    };
    writeFileSync(configFile, `${JSON.stringify(written, null, 2)}\n`);
    expect(withStore(layout, (store) => store.events())).toHaveLength(0);
    expect(
      writtenRegistry(loadLayout(root))?.sessions.find(({ name }) => name === PROJECT)?.address,
    ).toBe(PROJECT);

    const resumed = await operator("role", "add", REVIEW);
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({
      renamed: { from: PROJECT, to: MAIN },
      resumed: true,
    });
    expect(
      readRegistry(loadLayout(root)).sessions.find(({ name }) => name === PROJECT)?.address,
    ).toBe(MAIN);
  });

  it("finishes a resumed add with only store history under the project address", async () => {
    const { config, configFile, operator, root, startWork, work } = setup();
    startWork();
    const written = config();
    written.projects[PROJECT] = {
      ...written.projects[PROJECT],
      roles: ["main", "review"],
      defaultRole: "main",
    };
    writeFileSync(configFile, `${JSON.stringify(written, null, 2)}\n`);
    const current = loadLayout(root);
    renameRegistry(TEST_CLOCK, current, undefined, {
      address: (name) => (name === PROJECT ? MAIN : name),
      session: (name) => name,
    });
    expect(work()).toMatchObject({ row: { owner: PROJECT } });
    expect(readRegistry(current).sessions.some(({ address }) => address === PROJECT)).toBe(false);

    const resumed = await operator("role", "add", REVIEW);
    expect(resumed.code, resumed.err).toBe(EXIT_OK);
    expect(resumed.json).toMatchObject({
      renamed: { from: PROJECT, to: MAIN },
      resumed: true,
    });
    expect(work()).toMatchObject({ row: { owner: MAIN } });
    expect(readRegistry(current).sessions.some(({ address }) => address === PROJECT)).toBe(false);
  });
});
