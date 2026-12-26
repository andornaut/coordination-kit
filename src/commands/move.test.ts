import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXIT_OK, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import {
  coordinatorConfig,
  scratchDirectory,
  TEST_CLOCK,
  writeFixtureJson,
} from "../core/testFixtures.ts";
import { readRegistry } from "../registry/store.ts";
import { registerSessions, type SessionInput } from "../registry/testRegistry.ts";
import { moveFile } from "../store/moves.ts";
import { COORDINATOR, GAME, GAMEPLAY, TECH, withStore } from "../store/testStore.ts";
import { type ReasonedStoreError, StoreError } from "../store/types.ts";
import { takeWork } from "../store/work-records/work.ts";
import { type CliRun, runCli } from "../testCli.ts";
import { moveApps } from "./move.ts";

const HUB = "00000000-0000-4000-8000-0000000000e6";
const PI = "00000000-0000-4000-8000-0000000000e5";
const TECH_CREW = `${GAME}/tech`;
const ENV = { HOME: "/home/fixture", PATH: process.env.PATH };

type Run = (...argv: string[]) => Promise<CliRun>;
const at =
  (root: string, env: NodeJS.ProcessEnv = {}): Run =>
  (...argv) =>
    runCli(root, { ...ENV, ...env }, ["--root", root, "--format=json", ...argv]);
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

/** A workspace `old` with a game and two more apps, and an empty workspace `hub`. */
function workspaces({ sessions = [] as SessionInput[] } = {}) {
  const base = realpathSync(scratchDirectory("coordination-kit-move-"));
  const old = join(base, "old");
  const hub = join(base, "hub");
  const game = join(base, GAME);
  for (const path of [old, hub, game, join(base, "art-kit")]) {
    repository(path);
  }
  const { apps } = coordinatorConfig() as { apps: Record<string, unknown> };
  writeFixtureJson(join(old, "coordination-kit.json"), {
    apps: {
      [GAME]: apps[GAME],
      "art-kit": { path: "../art-kit" },
      "game-coordinator": { path: ".", short: "coord" },
    },
    schema: 3,
  });
  writeFixtureJson(join(hub, "coordination-kit.json"), { apps: { hub: { path: "." } }, schema: 3 });
  mkdirSync(join(old, "docs", "crews"), { recursive: true });
  writeFileSync(join(old, "docs", "crews", "tech.md"), "# Tech\n");
  registerSessions(loadLayout(old), [
    { conversation: COORDINATOR, crew: "game-coordinator" },
    { conversation: TECH, crew: TECH_CREW },
    { conversation: PI, crew: TECH_CREW, harness: "pi" },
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
      { conversation: TECH, crew: TECH_CREW },
      { holder: null, owner: TECH_CREW, parent: null, ref: { id, repository: GAME }, session },
    );
  });
}

/** An open question, started work, a taken message, an unread one and one to a crew that stays. */
async function openItems(old: string) {
  const tech = claude(old, TECH);
  const coordinator = claude(old, COORDINATOR);
  const taken = await send(coordinator, TECH_CREW, "Taken.");
  await ok(tech("msg", "inbox"));
  const unread = await send(coordinator, TECH_CREW, "Unread.");
  const own = await send(at(old), TECH_CREW, "From the operator.");
  const stays = await send(tech, "game-coordinator", "Stays.");
  await ok(tech("question", "open", "--title", "Ship?", "--option", "Yes", "--option", "No"));
  takeItem(old);
  return { own, stays, taken, unread };
}

const config = (root: string) =>
  JSON.parse(readFileSync(join(root, "coordination-kit.json"), "utf8")) as {
    apps: Record<string, Record<string, unknown>>;
  };
const names = (root: string) => readRegistry(loadLayout(root)).sessions.map(({ name }) => name);
const move = (
  from: string,
  to: string,
  apps: readonly string[] = [],
  { env = {}, wrote }: { env?: NodeJS.ProcessEnv; wrote?: (step: string) => void } = {},
) =>
  moveApps(
    { clock: TEST_CLOCK, env: { ...ENV, ...env }, layout: loadLayout(to) },
    loadLayout(from),
    apps,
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
  const inbox = await ok(tech("msg", "inbox"));
  expect(inbox.messages).toMatchObject([
    { body: "Taken.", from: "game-coordinator", fromRoot: old, id: ids.taken, state: "taken" },
    { body: "Unread.", from: "game-coordinator", fromRoot: old, id: ids.unread },
    { body: "From the operator.", from: "coordination-kit/operator", fromRoot: null, id: ids.own },
  ]);
  for (const { id } of inbox.messages as { id: string }[]) {
    // eslint-disable-next-line no-await-in-loop
    await ok(tech("msg", "close", id));
  }
  expect((await ok(tech("msg", "inbox"))).messages).toEqual([]);
  const { questions } = (await ok(tech("question", "list"))) as { questions: { id: string }[] };
  expect(questions).toMatchObject([
    { crew: TECH_CREW, options: [{ label: "Yes" }, { label: "No" }], title: "Ship?" },
  ]);
  await ok(tech("question", "answer", questions[0]!.id, "--text", "Yes."));
  withStore(loadLayout(hub), (store) => {
    expect(store.index.get("work", [GAME, "adw-0001"])).toMatchObject({
      assignee: "archie-tech",
      finished_at: null,
      owner: TECH_CREW,
    });
  });
}

describe("moving apps", () => {
  it("moves an app with its settings, sessions and open items, and keeps its history", async () => {
    const { game, hub, old } = workspaces();
    const ids = await openItems(old);
    const sentAt = withStore(
      loadLayout(old),
      (store) => store.index.get("messages", [ids.unread])!.created_at,
    );
    const moved = await move(old, hub, [GAME]);
    expect(moved).toMatchObject({
      apps: [{ app: GAME, path: game }],
      config: [join(hub, "coordination-kit.json"), join(old, "coordination-kit.json")],
      copied: [join(hub, "docs", "crews", "tech.md")],
      instructions: [{ action: "create", path: join(game, "AGENTS.md") }],
      messages: [ids.taken, ids.unread, ids.own],
      removedConfig: null,
      resumed: false,
      sessions: ["archie-tech", "archie-tech-pi"],
      work: [`${GAME}:adw-0001`],
    });
    expect(config(hub).apps[GAME]).toEqual({
      crews: ["art", "gameplay", "tech"],
      defaultCrew: "tech",
      name: "Archie",
      path: `../${GAME}`,
      short: "archie",
    });
    expect(Object.keys(config(old).apps)).toEqual(["art-kit", "game-coordinator"]);
    expect(names(old)).toEqual(["game-coordinator"]);
    expect(readFileSync(join(game, "AGENTS.md"), "utf8")).toContain(`--root ${hub} COMMAND`);
    withStore(loadLayout(hub), (store) => {
      expect(store.index.get("messages", [ids.unread])).toMatchObject({ created_at: sentAt });
    });
    await expectMoved(old, hub, ids);

    // The old workspace has nothing open of the app, but its history and what it sent.
    expect(await ok(at(old)("question", "list"))).toMatchObject({
      questions: [{ reason: `moved to ${hub}`, state: "cancelled" }],
    });
    expect((await ok(claude(old, COORDINATOR)("msg", "inbox"))).messages).toMatchObject([
      { from: TECH_CREW, id: ids.stays },
    ]);
    expect((await ok(at(old)("msg", "show", ids.unread))).message).toMatchObject({
      body: "Unread.",
      state: "closed",
    });
  });

  it("moves every app, and the history of the old workspace stays readable", async () => {
    const { hub, old } = workspaces();
    const ids = await openItems(old);
    const moved = await move(old, hub);
    expect(moved).toMatchObject({
      config: [join(hub, "coordination-kit.json")],
      removedConfig: join(old, "coordination-kit.json"),
    });
    expect(existsSync(join(old, "coordination-kit.json"))).toBe(false);
    expect(config(hub).apps).toMatchObject({
      "art-kit": { path: "../art-kit" },
      "game-coordinator": { path: "../old" },
      [GAME]: { instructionsRoot: "../old/docs/crews" },
      hub: { path: "." },
    });
    expect(names(hub)).toEqual(["game-coordinator", "archie-tech", "archie-tech-pi"]);
    expect((await ok(claude(hub, COORDINATOR)("msg", "inbox"))).messages).toMatchObject([
      { from: TECH_CREW, fromRoot: null, id: ids.stays, senderVerification: "verified" },
    ]);
    const archive = at(join(old, ".coordination-kit", "moved"));
    const { events } = (await ok(archive("msg", "history"))) as { events: unknown[] };
    expect(events.length).toBeGreaterThan(4);
    expect((await ok(archive("msg", "show", ids.taken))).message).toMatchObject({ body: "Taken." });
    await ok(archive("store", "verify"));
    const { problems } = (await at(hub)("check")).json as { problems: { code: string }[] };
    expect(problems.map(({ code }) => code)).not.toContain("app-root-conflict");
  });

  it("moves an app back with the items that are still open", async () => {
    const { hub, old } = workspaces();
    const ids = await openItems(old);
    await move(old, hub, [GAME]);
    await move(hub, old, [GAME]);
    await ok(at(old)("store", "prune"));
    await ok(at(hub)("store", "verify"));
    expect((await ok(claude(old, TECH)("msg", "inbox"))).messages).toMatchObject([
      { id: ids.taken },
      { id: ids.unread },
      { id: ids.own },
    ]);
    await move(old, hub, [GAME]);
    expect((await ok(claude(hub, TECH)("msg", "inbox"))).messages).toHaveLength(3);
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

describe("moving apps refusals", () => {
  type Roots = ReturnType<typeof workspaces>;
  it.each<[string, string, (roots: Roots) => Promise<unknown> | void]>([
    ["name-taken", GAME, ({ hub }) => edit(hub, ({ apps }) => (apps[GAME] = { path: "../x" }))],
    ["name-taken", "archie", ({ hub }) => edit(hub, ({ apps }) => (apps.hub!.short = "archie"))],
    [
      "session-name-taken",
      "archie-tech",
      ({ hub }) => {
        registerSessions(loadLayout(hub), [
          { conversation: GAMEPLAY, crew: "hub", name: "archie-tech" },
        ]);
      },
    ],
    [
      "item-taken",
      "question q-1",
      async ({ hub, old }) => {
        await ok(claude(old, TECH)("question", "open", "q-1", "--title", "A?"));
        registerSessions(loadLayout(hub), [{ conversation: GAMEPLAY, crew: "hub" }]);
        await ok(claude(hub, GAMEPLAY)("question", "open", "q-1", "--title", "B?"));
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
        mkdirSync(join(hub, "docs", "crews"), { recursive: true });
        writeFileSync(join(hub, "docs", "crews", "tech.md"), "# Other\n");
      },
    ],
    [
      "move-blocked",
      `launch.delivery.notify`,
      ({ old }) =>
        edit(old, (raw) => Object.assign(raw, { launch: { delivery: { notify: [TECH_CREW] } } })),
    ],
    [
      "move-blocked",
      "shares the checkout",
      ({ old }) => edit(old, ({ apps }) => (apps.twin = { path: `../${GAME}` })),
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

  it("refuses the workspace, the app, the caller and a session whose state is unknown", async () => {
    const { hub, old } = workspaces({
      sessions: [{ conversation: GAMEPLAY, crew: `${GAME}/gameplay`, harness: "codex" }],
    });
    registerSessions(loadLayout(hub), [{ conversation: HUB, crew: "hub" }]);
    expect(await refusal(move(old, old, [GAME]))).toEqual({ error: "move-same-workspace" });
    expect(await refusal(move(old, hub, ["nope"]))).toEqual({
      error: "app-unknown",
      reason: "nope",
    });
    expect(await refusal(move(old, hub, ["game-coordinator"]))).toMatchObject({
      error: "move-blocked",
    });
    // A session of the receiving root's app may move, as it may add; one that it does not know may not.
    const as = (conversation: string) => ({ env: { CLAUDE_CODE_SESSION_ID: conversation } });
    expect(await refusal(move(old, hub, ["art-kit"], as(COORDINATOR)))).toMatchObject({
      error: "caller-unbound",
    });
    expect(await refusal(move(old, hub, [GAME], as(HUB)))).toMatchObject({
      error: "session-running",
    });
    expect(await refusal(move(old, hub, [GAME]))).toEqual({
      error: "session-running",
      reason: "archie-gameplay",
    });
  });
});

describe("app add --move", () => {
  const add = (root: string, ...argv: string[]) => at(root)("app", "add", ...argv);
  const link = (checkout: string) =>
    JSON.parse(readFileSync(join(checkout, ".coordination-kit", "workspace.json"), "utf8"));

  it("brings over the app of a checkout and links it to its new workspace", async () => {
    const { base, game, hub, old } = workspaces();
    const ids = await openItems(old);
    const fresh = join(base, "fresh");
    repository(fresh);
    await ok(at(old)("init"));
    expect(link(game)).toEqual({ root: "../old", schema: 1 });
    const added = await ok(add(hub, game, fresh, "--move"));
    expect(added).toMatchObject({
      apps: [
        { app: GAME, duplicate: false },
        { app: "fresh", duplicate: false },
      ],
      moved: { apps: [{ app: GAME, path: game }], from: old, to: hub },
    });
    expect(link(game)).toEqual({ root: "../hub", schema: 1 });
    await expectMoved(old, hub, ids);
    expect(await ok(add(hub, game, "--move"))).toMatchObject({ duplicate: true, moved: null });
  });

  it("brings over every app of a workspace, its root included", async () => {
    const { hub, old } = workspaces();
    await ok(at(old)("init"));
    const text = await runCli(hub, ENV, ["app", "add", "--move", "--workspace", "../old"]);
    expect(text.code, text.err).toBe(EXIT_OK);
    expect(text.out).toContain(`Moved ${GAME}, art-kit, game-coordinator from ${old} to ${hub}\n`);
    expect(text.out).toContain("/old/.coordination-kit/moved msg history\n");
    expect(link(old)).toEqual({ root: "../hub", schema: 1 });
    const { problems } = (await at(hub)("check")).json as { problems: { code: string }[] };
    expect(problems.map(({ code }) => code)).not.toContain("app-root-conflict");
  });

  it.each(["source journal", "target journal", "AGENTS.md", "source configuration"])(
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
      expect(link(game)).toEqual({ root: "../hub", schema: 1 });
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
      ["--workspace", old],
      [game, "--move", "--workspace", old],
      [game, "--move", "--short", "game"],
      [game, third, "--move"],
      [],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await add(hub, ...argv)).code, argv.join(" ")).toBe(EXIT_USAGE);
    }
  });
});

describe("moving apps interruptions", () => {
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
    "AGENTS.md",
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
    expect(Object.keys(config(old).apps)).toEqual(["art-kit", "game-coordinator"]);
    expect(names(old)).toEqual(["game-coordinator"]);
    await expectMoved(old, hub, ids);
  });

  it("holds other changes of the app until the rerun, which also moves later messages", async () => {
    const { base, game, hub, old } = workspaces();
    await openItems(old);
    await interrupted(old, hub, "source journal");
    const pending = {
      error: "move-pending",
      reason: `finish it first in ${hub}: app add ${game} --move`,
    };
    const third = join(base, "third");
    repository(third);
    writeFixtureJson(join(third, "coordination-kit.json"), {
      apps: { third: { path: "." } },
      schema: 3,
    });
    expect(await refusal(move(old, third, [GAME]))).toEqual(pending);
    expect(await refusal(move(old, hub))).toEqual(pending);
    expect(await refusal(move(third, old))).toEqual(pending);
    for (const argv of [
      ["app", "rename", GAME, "other"],
      ["app", "remove", "art-kit"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect(JSON.parse((await at(old)(...argv)).err), argv.join(" ")).toEqual(pending);
    }
    const late = await send(claude(old, COORDINATOR), TECH_CREW, "Late.");
    await move(old, hub, [GAME]);
    const { messages } = await ok(claude(hub, TECH)("msg", "inbox"));
    expect(messages).toHaveLength(4);
    expect(messages).toContainEqual(expect.objectContaining({ body: "Late.", id: late }));
  });

  it("plans a follow-up again when the interruption comes before the store has it", async () => {
    const { hub, old } = workspaces();
    await openItems(old);
    await interrupted(old, hub, "target configuration");
    await send(claude(old, COORDINATOR), TECH_CREW, "Late.");
    await interrupted(old, hub, "plan");
    await move(old, hub, [GAME]);
    expect((await ok(claude(hub, TECH)("msg", "inbox"))).messages).toHaveLength(4);
  });
});
