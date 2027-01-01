import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { wakeFilePath, writeWakeFile } from "../adapters/shared/wakeFile.ts";
import { OPERATOR } from "../core/address.ts";
import { EXIT_OK, EXIT_USAGE } from "../core/cli/io.ts";
import {
  rememberWorkspace,
  workspaceRoots,
  workspacesOf,
} from "../core/configuration/findWorkspace.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import {
  coordinatorConfig,
  scratchDirectory,
  TEST_CLOCK,
  writeFixtureJson,
  writeUserConfig,
} from "../core/testFixtures.ts";
import { earlierRoots } from "../launch/sessions/grouping.ts";
import { readRegistry } from "../registry/store.ts";
import { registerSessions, type SessionInput } from "../registry/testRegistry.ts";
import { moveFile } from "../store/moves.ts";
import { COORDINATOR, GAME, GAMEPLAY, TECH, withStore } from "../store/testStore.ts";
import { type ReasonedStoreError, StoreError } from "../store/types.ts";
import {
  blockWork,
  readWorkRecord,
  reviewWork,
  takeWork,
  unblockWork,
} from "../store/work-records/work.ts";
import { type CliRun, runCli } from "../testCli.ts";
import { moveProjects } from "./move.ts";

const HUB = "00000000-0000-4000-8000-0000000000e6";
const PI = "00000000-0000-4000-8000-0000000000e5";
const TECH_ADDRESS = `${GAME}/tech`;
const ENV = { HOME: "/nonexistent/fixture", PATH: process.env.PATH };

type Run = (...argv: string[]) => Promise<CliRun>;
const at =
  (root: string, env: NodeJS.ProcessEnv = {}): Run =>
  (...argv) =>
    runCli(root, { ...ENV, ...env }, ["--workspace", root, "--format=json", ...argv]);
const claude = (root: string, conversation: string) =>
  at(root, { CLAUDE_CODE_SESSION_ID: conversation });

async function ok(run: Promise<CliRun>): Promise<Record<string, unknown>> {
  const { code, err, json } = await run;
  expect(code, err).toBe(EXIT_OK);
  return json!;
}

function repository(path: string): void {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: path });
  writeFileSync(join(path, ".gitignore"), "/.coordination-kit/\n");
}

/** A workspace `old` with a game and two more projects, and an empty workspace `hub`. */
function workspaces({ sessions = [] as SessionInput[] } = {}) {
  const base = realpathSync(scratchDirectory("coordination-kit-move-"));
  const old = join(base, "old");
  const hub = join(base, "hub");
  const game = join(base, GAME);
  for (const path of [old, hub, game, join(base, "art-kit")]) {
    repository(path);
  }
  const { projects } = coordinatorConfig() as { projects: Record<string, unknown> };
  writeFixtureJson(join(old, "coordination-kit.json"), {
    projects: {
      [GAME]: projects[GAME],
      "art-kit": { path: "../art-kit" },
      "game-coordinator": { path: ".", short: "coord" },
    },
    schema: 4,
  });
  writeFixtureJson(join(hub, "coordination-kit.json"), {
    projects: { hub: { path: "." } },
    schema: 4,
  });
  mkdirSync(join(old, "docs", "roles"), { recursive: true });
  writeFileSync(join(old, "docs", "roles", "tech.md"), "# Tech\n");
  registerSessions(loadLayout(old), [
    { conversation: COORDINATOR, address: "game-coordinator" },
    { conversation: TECH, address: TECH_ADDRESS },
    { conversation: PI, address: TECH_ADDRESS, harness: "pi" },
    ...sessions,
  ]);
  return { base, game, hub, old };
}

const send = async (run: Run, to: string, body: string, ...rest: string[]) =>
  ((await ok(run("msg", "send", "--to", to, "--body", body, ...rest))).message as { id: string })
    .id;

function takeItem(root: string, id = "adw-0001") {
  const session = { conversation: TECH, harness: "claude", name: "archie-tech" };
  withStore(loadLayout(root), (store) => {
    takeWork(
      store,
      { conversation: TECH, address: TECH_ADDRESS },
      { holder: null, owner: TECH_ADDRESS, parent: null, ref: { id, repository: GAME }, session },
    );
  });
}

/** An open question, started work, a taken message, an unread one and one to a role that stays. */
async function openItems(old: string) {
  const tech = claude(old, TECH);
  const coordinator = claude(old, COORDINATOR);
  const taken = await send(coordinator, TECH_ADDRESS, "Taken.");
  await ok(tech("msg", "list"));
  const unread = await send(coordinator, TECH_ADDRESS, "Unread.");
  const own = await send(at(old), TECH_ADDRESS, "From the operator.");
  const stays = await send(tech, "game-coordinator", "Stays.");
  await ok(tech("question", "open", "--text", "Ship?", "--option", "Yes", "--option", "No"));
  takeItem(old);
  return { own, stays, taken, unread };
}

const config = (root: string) =>
  JSON.parse(readFileSync(join(root, "coordination-kit.json"), "utf8")) as {
    projects: Record<string, Record<string, unknown>>;
  };
const names = (root: string) => readRegistry(loadLayout(root)).sessions.map(({ name }) => name);
const move = (
  from: string,
  to: string,
  projects: readonly string[] = [],
  { env = {}, wrote }: { env?: NodeJS.ProcessEnv; wrote?: (step: string) => void } = {},
) =>
  moveProjects(
    { clock: TEST_CLOCK, env: { ...ENV, ...env }, layout: loadLayout(to) },
    loadLayout(from),
    projects,
    wrote,
  );
/** The refusal of `run`, as a command prints it. */
const refusal = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => expect.unreachable("not refused"),
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(StoreError);
  const { code, reason } = error as ReasonedStoreError;
  return { error: code, ...(reason === undefined ? {} : { reason }) };
};

/** What the hub has of the game after a move, read and closed by the moved session. */
async function expectMoved(old: string, hub: string, ids: Awaited<ReturnType<typeof openItems>>) {
  await ok(at(old)("store", "verify"));
  await ok(at(hub)("store", "verify"));
  expect(existsSync(moveFile(loadLayout(hub)))).toBe(false);
  expect(names(hub)).toEqual(["archie-tech", "archie-tech-pi"]);
  const tech = claude(hub, TECH);
  const taken = await ok(tech("msg", "list"));
  expect(taken.messages).toMatchObject([
    { body: "Taken.", from: "game-coordinator", fromRoot: old, id: ids.taken, state: "taken" },
    { body: "Unread.", from: "game-coordinator", fromRoot: old, id: ids.unread },
    { body: "From the operator.", from: "coordination-kit/operator", fromRoot: null, id: ids.own },
  ]);
  for (const { id } of taken.messages as { id: string }[]) {
    // eslint-disable-next-line no-await-in-loop
    await ok(tech("msg", "close", id));
  }
  expect((await ok(tech("msg", "list"))).messages).toEqual([]);
  const { questions } = (await ok(tech("question", "list"))) as { questions: { id: string }[] };
  expect(questions).toMatchObject([
    { address: TECH_ADDRESS, options: [{ label: "Yes" }, { label: "No" }], text: "Ship?" },
  ]);
  await ok(tech("question", "answer", questions[0]!.id, "--text", "Yes."));
  withStore(loadLayout(hub), (store) => {
    expect(store.index.get("work", [GAME, "adw-0001"])).toMatchObject({
      assignee: "archie-tech",
      finished_at: null,
      owner: TECH_ADDRESS,
    });
  });
}

describe("moving projects", () => {
  it("removes the wake file of a moved session from the workspace that it leaves", async () => {
    const { hub, old } = workspaces();
    const layout = loadLayout(old);
    writeWakeFile(TEST_CLOCK, layout, { count: 1, session: "archie-tech" });
    await move(old, hub, [GAME]);
    expect(existsSync(wakeFilePath(layout, "archie-tech"))).toBe(false);
  });

  it("takes along the block and the review of an item that nobody took", async () => {
    const { hub, old } = workspaces();
    const actor = { address: OPERATOR, conversation: null };
    const sha = "a".repeat(40);
    const review = {
      base: sha,
      findings: [],
      harness: "pi",
      head: sha,
      paths: [],
      verdict: "pass",
    } as const;
    const ref = (id: string) => ({ id, repository: GAME });
    withStore(loadLayout(old), (store) => {
      const block = (id: string) =>
        blockWork(store, actor, { owner: null, reason: "Wait.", ref: ref(id) });
      block("adw-0001");
      block("adw-0002");
      unblockWork(store, actor, { ref: ref("adw-0002") });
      reviewWork(store, actor, { ref: ref("adw-0003"), review });
    });
    expect((await move(old, hub, [GAME])).work).toEqual([`${GAME}:adw-0001`, `${GAME}:adw-0003`]);
    withStore(loadLayout(hub), (store) => {
      expect(readWorkRecord(store, ref("adw-0001"))).toMatchObject({
        block: { owner: null, reason: "Wait." },
        startedAt: null,
        state: "blocked",
      });
      expect(readWorkRecord(store, ref("adw-0002"))).toBeNull();
      expect(store.index.get("work", [GAME, "adw-0003"])!.review).toContain(sha);
    });
  });

  it("moves and reads a question and a block that are longer than new ones may be", async () => {
    const { hub, old } = workspaces();
    const id = `q-${"a".repeat(126)}`;
    const [title, reason] = ["T".repeat(5000), "R".repeat(2000)];
    const actor = { address: TECH_ADDRESS, conversation: TECH };
    withStore(loadLayout(old), (store) => {
      const question = {
        address: TECH_ADDRESS,
        id,
        options: null,
        session: null,
        title,
        work: null,
      };
      const kind = "question.opened";
      store.append({ actor, key: `${kind}:${id}`, kind, payload: question });
      const block = { blockOwner: null, id: "adw-0001", reason, repository: GAME };
      store.record({ actor, key: "work.blocked:old", kind: "work.blocked", payload: block });
    });
    expect((await ok(at(old)("question", "list"))).questions).toMatchObject([{ id, text: title }]);
    await move(old, hub, [GAME]);
    await ok(at(hub)("store", "verify"));
    withStore(loadLayout(hub), (store) => {
      const record = readWorkRecord(store, { id: "adw-0001", repository: GAME });
      expect(record?.block?.reason).toBe(reason);
    });
    const answered = await ok(at(hub)("question", "answer", id, "--text", "Yes."));
    expect(answered.question).toMatchObject({ id, state: "answered", text: title });
  });

  it("moves a project with its settings, sessions and open items, and keeps its history", async () => {
    const { game, hub, old } = workspaces();
    const ids = await openItems(old);
    const sentAt = withStore(
      loadLayout(old),
      (store) => store.index.get("messages", [ids.unread])!.created_at,
    );
    writeUserConfig({ launch: { mode: "bypass" } });
    const moved = await move(old, hub, [GAME]);
    // The user's defaults stay in the user's file.
    expect(config(hub)).not.toHaveProperty("launch");
    expect(moved).toMatchObject({
      projects: [{ project: GAME, path: game }],
      config: [join(hub, "coordination-kit.json"), join(old, "coordination-kit.json")],
      copied: [join(hub, "docs", "roles", "tech.md")],
      messages: [ids.taken, ids.unread, ids.own],
      removedConfig: null,
      resumed: false,
      sessions: ["archie-tech", "archie-tech-pi"],
      work: [`${GAME}:adw-0001`],
    });
    expect(config(hub).projects[GAME]).toEqual({
      roles: ["art", "gameplay", "tech"],
      defaultRole: "tech",
      name: "Archie",
      path: `../${GAME}`,
      short: "archie",
    });
    expect(Object.keys(config(old).projects)).toEqual(["art-kit", "game-coordinator"]);
    expect(names(old)).toEqual(["game-coordinator"]);
    withStore(loadLayout(hub), (store) => {
      expect(store.index.get("messages", [ids.unread])).toMatchObject({ created_at: sentAt });
    });
    await expectMoved(old, hub, ids);
    // Codex keeps the conversations of the project under the old root, which is no earlier root of this one.
    expect(earlierRoots(join(hub, ".coordination-kit", "launch"))).toEqual([old]);
    expect(await ok(at(hub)("session", "list"))).toMatchObject({ earlierRoots: [] });

    // The old workspace has nothing open of the project, but its history and what it sent.
    expect(await ok(at(old)("question", "list", "--state", "cancelled"))).toMatchObject({
      questions: [{ reason: `moved to ${hub}`, state: "cancelled" }],
    });
    expect((await ok(claude(old, COORDINATOR)("msg", "list"))).messages).toMatchObject([
      { from: TECH_ADDRESS, id: ids.stays },
    ]);
    expect((await ok(at(old)("msg", "show", ids.unread))).message).toMatchObject({
      body: "Unread.",
      state: "closed",
    });
  });

  it("moves every project, and the history of the old workspace stays readable", async () => {
    const { hub, old } = workspaces();
    const ids = await openItems(old);
    const moved = await move(old, hub);
    expect(moved).toMatchObject({
      config: [join(hub, "coordination-kit.json")],
      removedConfig: join(old, "coordination-kit.json"),
    });
    expect(existsSync(join(old, "coordination-kit.json"))).toBe(false);
    expect(config(hub).projects).toMatchObject({
      "art-kit": { path: "../art-kit" },
      "game-coordinator": { path: "../old" },
      [GAME]: { instructionsRoot: "../old/docs/roles" },
      hub: { path: "." },
    });
    expect(names(hub)).toEqual(["game-coordinator", "archie-tech", "archie-tech-pi"]);
    expect((await ok(claude(hub, COORDINATOR)("msg", "list"))).messages).toMatchObject([
      { from: TECH_ADDRESS, fromRoot: null, id: ids.stays, senderVerification: "verified" },
    ]);
    const archive = at(join(old, ".coordination-kit", "moved"));
    const { events } = (await ok(archive("msg", "history"))) as { events: unknown[] };
    expect(events.length).toBeGreaterThan(4);
    expect((await ok(archive("msg", "show", ids.taken))).message).toMatchObject({ body: "Taken." });
    await ok(archive("store", "verify"));
    // Reading it does not make a second workspace with the moved projects.
    expect(workspaceRoots()).toContain(hub);
    expect(workspaceRoots()).not.toContain(join(old, ".coordination-kit", "moved"));
    const { problems } = (await at(hub)("check")).json as { problems: { code: string }[] };
    expect(problems.map(({ code }) => code)).not.toContain("project-root-conflict");
  });

  it("keeps the roots that a project left in earlier moves", async () => {
    const { base, hub, old } = workspaces();
    const third = join(base, "third");
    repository(third);
    writeFixtureJson(join(third, "coordination-kit.json"), {
      projects: { third: { path: "." } },
      schema: 4,
    });
    await move(old, hub, [GAME]);
    await move(hub, third, [GAME]);
    expect(earlierRoots(join(third, ".coordination-kit", "launch"))).toEqual([old, hub]);
  });

  it("moves a project back with the items that are still open", async () => {
    const { hub, old } = workspaces();
    const ids = await openItems(old);
    await move(old, hub, [GAME]);
    await move(hub, old, [GAME]);
    await ok(at(old)("store", "prune"));
    await ok(at(hub)("store", "verify"));
    expect((await ok(claude(old, TECH)("msg", "list"))).messages).toMatchObject([
      { id: ids.taken },
      { id: ids.unread },
      { id: ids.own },
    ]);
    await move(old, hub, [GAME]);
    expect((await ok(claude(hub, TECH)("msg", "list"))).messages).toHaveLength(3);
  });
});

/** The state a refusal must leave as it is. */
const state = (...roots: string[]) =>
  roots.map((root) => [
    readFileSync(join(root, "coordination-kit.json"), "utf8"),
    readRegistry(loadLayout(root)),
    withStore(loadLayout(root), (store) => store.head()),
    existsSync(moveFile(loadLayout(root))),
  ]);

const edit = (root: string, change: (raw: ReturnType<typeof config>) => void) => {
  const raw = config(root);
  change(raw);
  writeFixtureJson(join(root, "coordination-kit.json"), raw);
};

describe("moving projects refusals", () => {
  it("refuses a project ID of a third workspace, but not that of the source, also when repeated", async () => {
    vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
    const { base, hub, old } = workspaces();
    const third = join(base, "third");
    repository(third);
    writeFixtureJson(join(third, "coordination-kit.json"), {
      projects: { "art-kit": { path: "." } },
      schema: 4,
    });
    for (const root of [old, hub, third]) {
      rememberWorkspace(root);
    }
    const before = state(old, hub);
    await expect(move(old, hub, ["art-kit"])).rejects.toMatchObject({
      code: "name-taken",
      reason: expect.stringContaining(`another workspace has a project art-kit: ${third}`),
    });
    expect(state(old, hub)).toEqual(before);

    const stop = (step: string) => {
      if (step === "target configuration") {
        throw new Error("stopped");
      }
    };
    await expect(move(old, hub, [GAME], { wrote: stop })).rejects.toThrow("stopped");
    expect(await move(old, hub, [GAME])).toMatchObject({ projects: [{ project: GAME }] });
  });

  it("refuses the ID of a checkout without a workspace before it moves another", async () => {
    vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
    const { base, game, hub, old } = workspaces();
    const third = join(base, "elsewhere", "paint");
    const paint = join(base, "paint");
    repository(third);
    repository(paint);
    writeFixtureJson(join(third, "coordination-kit.json"), {
      projects: { paint: { path: "." } },
      schema: 4,
    });
    rememberWorkspace(third);
    await ok(at(old)("init"));
    const before = state(old, hub);
    const { err } = await at(hub)("project", "add", game, paint, "--move");
    expect(err).toContain('"error":"name-taken"');
    expect(state(old, hub)).toEqual(before);
  });

  type Roots = ReturnType<typeof workspaces>;
  it.each<[string, string, (roots: Roots) => Promise<unknown> | void]>([
    [
      "name-taken",
      GAME,
      ({ hub }) => edit(hub, ({ projects }) => (projects[GAME] = { path: "../x" })),
    ],
    [
      "name-taken",
      "archie",
      ({ hub }) => edit(hub, ({ projects }) => (projects.hub!.short = "archie")),
    ],
    [
      "task-open",
      `${TECH_ADDRESS}/task-1 (claude)`,
      ({ old }) => {
        registerSessions(loadLayout(old), [
          {
            address: `${TECH_ADDRESS}/task-1`,
            conversation: "00000000-0000-4000-8000-0000000000fa",
          },
        ]);
      },
    ],
    [
      "session-name-taken",
      "archie-tech",
      ({ hub }) => {
        registerSessions(loadLayout(hub), [
          { conversation: GAMEPLAY, address: "hub", name: "archie-tech" },
        ]);
      },
    ],
    [
      "session-name-taken",
      "hub",
      ({ hub }) => {
        registerSessions(loadLayout(hub), [{ conversation: TECH, address: "hub" }]);
      },
    ],
    [
      "item-taken",
      "question q-1",
      async ({ hub, old }) => {
        await ok(claude(old, TECH)("question", "open", "q-1", "--text", "A?"));
        registerSessions(loadLayout(hub), [{ conversation: GAMEPLAY, address: "hub" }]);
        await ok(claude(hub, GAMEPLAY)("question", "open", "q-1", "--text", "B?"));
      },
    ],
    [
      "item-taken",
      `work item ${GAME}:adw-0001`,
      ({ hub, old }) => {
        takeItem(old);
        takeItem(hub);
      },
    ],
    [
      "instructions-conflict",
      "tech.md",
      ({ hub }) => {
        mkdirSync(join(hub, "docs", "roles"), { recursive: true });
        writeFileSync(join(hub, "docs", "roles", "tech.md"), "# Other\n");
      },
    ],
    [
      "move-blocked",
      `launch.delivery.notify`,
      ({ old }) =>
        edit(old, (raw) =>
          Object.assign(raw, { launch: { delivery: { notify: [TECH_ADDRESS] } } }),
        ),
    ],
    [
      "move-blocked",
      "coordinator in",
      ({ old }) => edit(old, (raw) => Object.assign(raw, { coordinator: GAME })),
    ],
    [
      "move-blocked",
      "shares the checkout",
      ({ old }) => edit(old, ({ projects }) => (projects.twin = { path: `../${GAME}` })),
    ],
  ])("refuses %s, naming %s, and writes nothing", async (code, reason, change) => {
    const roots = workspaces();
    await change(roots);
    const before = state(roots.old, roots.hub);
    expect(await refusal(move(roots.old, roots.hub, [GAME]))).toMatchObject({
      error: code,
      reason: expect.stringContaining(reason),
    });
    expect(state(roots.old, roots.hub)).toEqual(before);
  });

  it("refuses the workspace, the project, the caller and a session whose state is unknown", async () => {
    const { hub, old } = workspaces({
      sessions: [{ conversation: GAMEPLAY, address: `${GAME}/gameplay`, harness: "codex" }],
    });
    registerSessions(loadLayout(hub), [{ conversation: HUB, address: "hub" }]);
    expect(await refusal(move(old, old, [GAME]))).toEqual({ error: "move-same-workspace" });
    expect(await refusal(move(old, hub, ["nope"]))).toEqual({
      error: "project-unknown",
      reason: "there is no project nope; session list prints the projects",
    });
    expect(await refusal(move(old, hub, ["game-coordinator"]))).toMatchObject({
      error: "move-blocked",
    });
    // A session of the receiving workspace's coordinator may move, as it may add; one that it does not know
    // may not.
    const as = (conversation: string) => ({ env: { CLAUDE_CODE_SESSION_ID: conversation } });
    expect(await refusal(move(old, hub, ["art-kit"], as(COORDINATOR)))).toMatchObject({
      error: "caller-unbound",
    });
    expect(await refusal(move(old, hub, [GAME], as(HUB)))).toMatchObject({
      error: "session-running",
    });
    expect(await refusal(move(old, hub, [GAME]))).toEqual({
      error: "session-running",
      reason: `stop first with session stop: ${GAME}/gameplay (codex)`,
    });
  });
});

describe("project add --move", () => {
  const add = (root: string, ...argv: string[]) => at(root)("project", "add", ...argv);

  it("brings over the project of a checkout, which then is in its new workspace", async () => {
    const { base, game, hub, old } = workspaces();
    const ids = await openItems(old);
    const fresh = join(base, "fresh");
    repository(fresh);
    await ok(at(old)("init"));
    expect(workspacesOf(game)).toEqual([old]);
    const added = await ok(add(hub, game, fresh, "--move"));
    expect(added).toMatchObject({
      projects: [
        { project: GAME, duplicate: false },
        { project: "fresh", duplicate: false },
      ],
      moved: { projects: [{ project: GAME, path: game }], from: old, workspace: hub },
    });
    expect(workspacesOf(game)).toEqual([hub]);
    await expectMoved(old, hub, ids);
    expect(await ok(add(hub, game, "--move"))).toMatchObject({ duplicate: true, moved: null });
  });

  it("brings over every project of a workspace, its root included", async () => {
    const { hub, old } = workspaces();
    await ok(at(old)("init"));
    const text = await runCli(hub, ENV, ["project", "add", "--from", "../old"]);
    expect(text.code, text.err).toBe(EXIT_OK);
    expect(text.out).toContain(`Moved ${GAME}, art-kit, game-coordinator from ${old} to ${hub}\n`);
    expect(text.out).toContain("/old/.coordination-kit/moved msg history\n");
    expect(workspacesOf(old)).toEqual([hub]);
    const { problems } = (await at(hub)("check")).json as { problems: { code: string }[] };
    expect(problems.map(({ code }) => code)).not.toContain("project-root-conflict");
  });

  it.each(["source journal", "target journal", "checkouts", "source configuration"])(
    "finishes a move interrupted after the %s when it runs again",
    async (step) => {
      const { game, hub, old } = workspaces();
      const ids = await openItems(old);
      await ok(at(old)("init"));
      const stop = (wrote: string) => {
        if (wrote === step) {
          throw new Error("interrupted");
        }
      };
      await expect(move(old, hub, [GAME], { wrote: stop })).rejects.toThrow("interrupted");
      expect(await ok(add(hub, game, "--move"))).toMatchObject({ moved: { resumed: true } });
      expect(existsSync(moveFile(loadLayout(old)))).toBe(false);
      expect(workspacesOf(game)).toEqual([hub]);
      await expectMoved(old, hub, ids);
    },
  );

  it("refuses options that a move does not take, and PATHs of two workspaces", async () => {
    const { base, game, hub, old } = workspaces();
    await ok(at(old)("init"));
    const third = join(base, "third");
    repository(third);
    await ok(at(third)("init"));
    for (const argv of [
      ["--move"],
      [game, "--from", old],
      ["--move", "--from", old],
      ["--from", old, "--short", "game"],
      [game, "--move", "--short", "game"],
      [],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await add(hub, ...argv)).code, argv.join(" ")).toBe(EXIT_USAGE);
    }
    const separate = await add(hub, game, third, "--move");
    expect(separate.code).toBe(EXIT_USAGE);
    expect(separate.err).toContain(
      "the PATHs are in different workspaces: move those of one at a time",
    );
    expect(separate.err).not.toContain(game);
    expect(separate.err).not.toContain(third);
    // One PATH that two workspaces have.
    const both = config(third);
    writeFixtureJson(join(third, "coordination-kit.json"), {
      ...both,
      projects: { ...both.projects, twice: { path: relative(third, game) } },
    });
    const shared = await add(hub, game, "--move");
    expect(shared.err).toContain("workspace-ambiguous");
    expect(shared.err).toContain("several workspaces have the checkout");
  });
});

describe("moving projects interruptions", () => {
  const interrupted = (old: string, hub: string, step: string) =>
    expect(
      move(old, hub, [GAME], {
        wrote: (written) => {
          if (written === step) {
            throw new Error("interrupted");
          }
        },
      }),
    ).rejects.toThrow("interrupted");

  it.each([
    "plan",
    "source journal",
    "target journal",
    "instruction files",
    "target configuration",
    "target registry",
    "checkouts",
    "source registry",
    "source configuration",
  ])("finishes a move interrupted after the %s, with each item once", async (step) => {
    const { hub, old } = workspaces();
    const ids = await openItems(old);
    await interrupted(old, hub, step);
    const finished = await move(old, hub, [GAME]);
    // Before the source journal has the move, a rerun is a new one.
    expect(finished.resumed).toBe(step !== "plan");
    expect(existsSync(moveFile(loadLayout(old)))).toBe(false);
    expect(Object.keys(config(old).projects)).toEqual(["art-kit", "game-coordinator"]);
    expect(names(old)).toEqual(["game-coordinator"]);
    await expectMoved(old, hub, ids);
  });

  it("holds other changes of the project until the rerun, which also moves later messages", async () => {
    const { base, game, hub, old } = workspaces();
    await openItems(old);
    await interrupted(old, hub, "source journal");
    const pending = {
      error: "move-pending",
      reason: `finish it first in ${hub}: project add ${game} --move`,
    };
    const third = join(base, "third");
    repository(third);
    writeFixtureJson(join(third, "coordination-kit.json"), {
      projects: { third: { path: "." } },
      schema: 4,
    });
    expect(await refusal(move(old, third, [GAME]))).toEqual(pending);
    expect(await refusal(move(old, hub))).toEqual(pending);
    expect(await refusal(move(third, old))).toEqual(pending);
    for (const argv of [
      ["project", "rename", GAME, "other"],
      ["project", "remove", "art-kit"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(JSON.parse((await at(old)(...argv)).err), argv.join(" ")).toEqual(pending);
    }
    const late = await send(claude(old, COORDINATOR), TECH_ADDRESS, "Late.");
    await move(old, hub, [GAME]);
    const { messages } = await ok(claude(hub, TECH)("msg", "list"));
    expect(messages).toHaveLength(4);
    expect(messages).toContainEqual(expect.objectContaining({ body: "Late.", id: late }));
  });

  it("takes along a session that joined after the interruption", async () => {
    const { hub, old } = workspaces();
    await interrupted(old, hub, "source journal");
    registerSessions(loadLayout(old), [{ address: `${GAME}/gameplay`, conversation: GAMEPLAY }]);
    await move(old, hub, [GAME]);
    expect(names(hub)).toEqual(["archie-tech", "archie-tech-pi", "archie-gameplay"]);
  });

  it("keeps a copied instruction file that was edited after the interruption", async () => {
    const { hub, old } = workspaces();
    await interrupted(old, hub, "instruction files");
    const copy = join(hub, "docs", "roles", "tech.md");
    writeFileSync(copy, "# Edited\n");
    await move(old, hub, [GAME]);
    expect(readFileSync(copy, "utf8")).toBe("# Edited\n");
  });

  it("plans a follow-up again when the interruption comes before the store has it", async () => {
    const { hub, old } = workspaces();
    await openItems(old);
    await interrupted(old, hub, "target configuration");
    await send(claude(old, COORDINATOR), TECH_ADDRESS, "Late.");
    const closed = await send(claude(old, COORDINATOR), TECH_ADDRESS, "Closed.");
    await interrupted(old, hub, "plan");
    await ok(claude(old, TECH)("msg", "list"));
    await ok(claude(old, TECH)("msg", "close", closed));
    await move(old, hub, [GAME]);
    const { messages } = await ok(claude(hub, TECH)("msg", "list"));
    expect((messages as { body: string }[]).map(({ body }) => body)).toEqual([
      "Taken.",
      "Unread.",
      "From the operator.",
      "Late.",
    ]);
  });
});
