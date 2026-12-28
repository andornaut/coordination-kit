// The workspace that each command uses, from a folder outside any, from below one, and in a session of
// another one.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { pinnedCli } from "../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { rememberWorkspace, workspaceRoots } from "../core/configuration/findWorkspace.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { writeLink } from "../core/configuration/workspaceLink.ts";
import { scratchDirectory, writeFixtureJson } from "../core/testFixtures.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { runCli } from "../testCli.ts";
import { ruleOf } from "./commandWorkspace.ts";
import { COMMANDS } from "./spec.ts";

const HOME = "/nonexistent/fixture";
const DESK = "00000000-0000-4000-8000-0000000000f1";
const SHOP = "00000000-0000-4000-8000-0000000000f2";
const STRANGER = "00000000-0000-4000-8000-0000000000f3";
const PINNED = "node_modules/@andornaut/coordination-kit";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
  });

/** A workspace at `root` with the one project ID, a session of it and an installed kit. */
function workspace(root: string, id: string, conversation: string, repository = true): string {
  mkdirSync(join(root, "src/deep"), { recursive: true });
  if (repository) {
    git(root, "init", "-q", "--initial-branch=main");
  }
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n/node_modules/\n");
  writeFixtureJson(join(root, "coordination-kit.json"), {
    projects: { [id]: { path: "." } },
    schema: 4,
  });
  registerSessions(loadLayout(root), [{ address: id, conversation }]);
  mkdirSync(join(root, PINNED, "dist"), { recursive: true });
  writeFileSync(join(root, PINNED, "package.json"), '{"version":"0.0.1"}');
  writeFileSync(join(root, PINNED, "dist/cli.js"), "");
  return root;
}

/** The recorded workspaces depot and shop, the folder that holds both, and one of the user's state. */
function setup() {
  vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const parent = realpathSync(scratchDirectory("ck-any-folder-"));
  const depot = workspace(join(parent, "depot"), "depot", DESK);
  const shop = workspace(join(parent, "shop"), "shop", SHOP);
  rememberWorkspace(depot);
  rememberWorkspace(shop);
  const entry = join(parent, "calling.js");
  writeFileSync(entry, "");
  /** The workspace whose installed kit runs `argv` in `cwd`, or null when the calling copy does. */
  const runs = (cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) =>
    pinnedCli({ cwd, entry, env: { HOME, ...env } }, argv)?.root ?? null;
  const json = (cwd: string, env: NodeJS.ProcessEnv, ...argv: string[]) =>
    runCli(cwd, { HOME, ...env }, ["--format=json", ...argv]);
  return { depot, json, parent, runs, shop };
}

const claude = (conversation: string) => ({ CLAUDE_CODE_SESSION_ID: conversation });

describe("the current workspace", () => {
  it("is the one at or above the working directory, also from a linked worktree", () => {
    const { depot, runs, shop } = setup();
    git(depot, "add", "-A");
    git(depot, "commit", "-qm", "x");
    git(depot, "worktree", "add", "-q", ".worktrees/dp-0001");
    const linked = join(depot, ".worktrees/dp-0001/src");
    mkdirSync(join(linked, "new"), { recursive: true });
    for (const cwd of [depot, join(depot, "src/deep"), linked, join(linked, "new")]) {
      expect(runs(cwd, {}, "wake", "pause")).toBe(depot);
      expect(runs(cwd, {}, "--workspace", shop, "wake", "pause")).toBe(shop);
      expect(runs(cwd, { COORDINATION_KIT_WORKSPACE: shop }, "wake", "pause")).toBe(shop);
    }
  });

  it("is the nearer of a workspace and the link of a checkout inside it", () => {
    const { depot, runs, shop } = setup();
    const inner = join(depot, "inner");
    mkdirSync(join(inner, "src"), { recursive: true });
    git(inner, "init", "-q");
    writeFixtureJson(join(shop, "coordination-kit.json"), {
      projects: { inner: { path: "../depot/inner" }, shop: { path: "." } },
      schema: 4,
    });
    expect(runs(join(inner, "src"), {}, "wake", "pause")).toBe(depot);
    writeLink(inner, shop);
    expect(runs(inner, {}, "wake", "pause")).toBe(shop);
    expect(runs(join(inner, "src"), {}, "wake", "pause")).toBe(shop);
    expect(runs(join(depot, "src"), {}, "wake", "pause")).toBe(depot);
  });

  it("runs no code of a folder above that the user has not used, or that another user owns", async () => {
    const { json, parent, runs } = setup();
    const shared = workspace(join(parent, "shared"), "shared", STRANGER, false);
    const below = join(shared, "src");
    expect(runs(below, {}, "wake", "pause")).toBeNull();
    const refused = await json(below, {}, "wake", "pause");
    expect(refused.err).toContain(`run a command in ${shared} itself before one below it`);
    // The top of the Git checkout that holds the working directory counts without a record.
    git(shared, "init", "-q");
    expect(runs(below, {}, "wake", "pause")).toBe(shared);
    rmSync(join(shared, ".git"), { recursive: true });
    rememberWorkspace(shared);
    expect(runs(below, {}, "wake", "pause")).toBe(shared);

    const user = process.getuid!();
    const spy = vi.spyOn(process, "getuid").mockReturnValue(user + 1);
    onTestFinished(() => spy.mockRestore());
    for (const cwd of [shared, below]) {
      expect(runs(cwd, {}, "wake", "pause")).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await json(cwd, {}, "wake", "pause");
      expect(code).toBe(EXIT_REFUSED);
      expect(err).toContain('"error":"workspace-foreign"');
      expect(runs(cwd, {}, "--workspace", shared, "wake", "pause")).toBe(shared);
    }
    // A recorded one of another user is as if unknown to every command, and the records are named.
    expect(workspaceRoots()).toEqual([]);
    expect(runs(parent, {}, "session", "list", "depot")).toBeNull();
    for (const argv of [
      ["session", "list", "depot"],
      ["msg", "send", "--to", "depot", "--body", "x"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await json(parent, {}, ...argv);
      expect(code).toBe(EXIT_REFUSED);
      expect(err).toContain("names a workspace of another user");
    }
    expect((await json(parent, {}, "status")).err).toContain('"error":"workspace-required"');
  });
});

describe("a command outside a workspace", () => {
  it("is refused with the workspaces to choose from, after its arguments are checked", async () => {
    const { depot, json, parent, runs, shop } = setup();
    for (const argv of [
      ["check"],
      ["project", "add", "x"],
      ["session", "start"],
      ["session", "stop", "--all"],
      ["session", "restart", "--harness", "claude"],
      ["session", "regroup", "--all"],
      ["session", "instruct", "--all"],
      ["msg", "send", "--to", "depot", "--from", "x", "--body", "x"],
      ["msg", "history"],
      ["question", "list"],
      ["work", "show", "dp-0001"],
      ["work", "take", "dp-0001"],
      ["work", "sync"],
      ["summary", "close"],
      ["store", "prune"],
      ["store", "verify"],
      ["wake", "pause"],
      ["wake", "resume"],
    ]) {
      expect(runs(parent, {}, ...argv)).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await json(parent, {}, ...argv);
      expect([argv, code]).toEqual([argv, EXIT_REFUSED]);
      expect(JSON.parse(err)).toEqual({
        error: "workspace-required",
        reason: "the folder is in no workspace; go to one, or name it with --workspace",
        workspaces: [depot, shop],
      });
    }
    expect((await runCli(parent, { HOME }, ["wake", "pause"])).err).toBe(
      "coordination-kit: the folder is in no workspace; go to one, or name it with --workspace " +
        `(workspace-required)\n  ${depot}\n  ${shop}\n`,
    );
    expect((await json(parent, {}, "wake", "pause", "--no")).code).toBe(EXIT_USAGE);
    vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
    expect((await json(parent, {}, "status")).err).toContain("run init in a repository");
  });

  it("answers the commands that need no workspace", async () => {
    const { json, parent } = setup();
    for (const argv of [
      ["instructions", "list"],
      ["instructions", "show", "work"],
      ["completion", "bash"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await json(parent, {}, ...argv);
      expect(code, err).toBe(EXIT_OK);
    }
    expect(COMMANDS.filter((command) => ruleOf(command) === "any")).toHaveLength(8);
  });
});

describe("a report outside a workspace", () => {
  it("covers every workspace under its heading, also when one cannot be read", async () => {
    const { depot, json, parent, runs, shop } = setup();
    for (const argv of [["status"], ["session", "list"], ["work", "list"]]) {
      expect(runs(parent, {}, ...argv)).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      const { json: several } = await json(parent, {}, ...argv);
      expect(several).toMatchObject({ schema: 1, workspaces: [{}, {}] });
      // eslint-disable-next-line no-await-in-loop
      const inside = await json(depot, {}, ...argv);
      expect(inside.json).not.toHaveProperty("workspaces");
      expect(Object.keys((several!.workspaces as object[])[0]!)).toEqual(Object.keys(inside.json!));
    }
    const text = await runCli(parent, { HOME }, ["session", "list"]);
    expect(text).toMatchObject({
      code: EXIT_OK,
      out:
        `Workspace ${depot}\n1 role\n- depot, default: claude (lead)\n\n` +
        `Workspace ${shop}\n1 role\n- shop, default: claude (lead)\n`,
    });
    // An address selects one workspace.
    expect((await json(parent, {}, "session", "list", "shop")).json).toMatchObject({
      projects: [{ project: "shop" }],
    });
    expect(await json(parent, {}, "session", "list", "--bogus")).toMatchObject({
      code: EXIT_USAGE,
      out: "",
    });

    writeFileSync(join(depot, "coordination-kit.json"), "{}");
    const broken = await json(parent, {}, "session", "list");
    expect(broken).toMatchObject({
      code: EXIT_INVALID,
      err: "",
      json: {
        workspaces: [
          { error: "config-invalid", schema: 1, workspace: depot },
          { projects: [{ project: "shop" }] },
        ],
      },
    });
    const { out } = await runCli(parent, { HOME }, ["session", "list"]);
    expect(out).toMatch(/^Workspace \S+\/depot\nNot read: .+ \(config-invalid\)\n\nWorkspace /u);
  });
});

describe("a command below a workspace that does not count", () => {
  it("reads nothing of another user's, and goes where the command names a workspace", async () => {
    const { depot, json, parent, runs } = setup();
    const below = join(workspace(join(parent, "shared"), "depot", STRANGER, false), "src");
    const foreign = process.getuid!() + 1;
    const spy = vi.spyOn(process, "getuid");
    onTestFinished(() => spy.mockRestore());
    /** The owner of what the next lookups find is another user, after `own` lookups. */
    const strange = (own: number) => {
      for (let count = 0; count < own; count += 1) {
        spy.mockReturnValueOnce(foreign - 1);
      }
      spy.mockReturnValueOnce(foreign);
    };
    strange(1);
    expect(runs(below, {}, "session", "list", "depot")).toBe(depot);
    strange(1);
    expect((await json(below, {}, "status")).err).toContain('"error":"workspace-foreign"');

    // Only a private state folder there.
    const secret = join(parent, "secret");
    mkdirSync(join(secret, "src"), { recursive: true });
    mkdirSync(join(secret, ".coordination-kit"), { mode: 0 });
    strange(1);
    expect(runs(join(secret, "src"), {}, "session", "list", "depot")).toBe(depot);
    chmodSync(join(secret, ".coordination-kit"), 0o700);

    // A link of the user to a workspace of another one, whose configuration is not read.
    const theirs = join(parent, "theirs");
    mkdirSync(theirs);
    writeFileSync(join(theirs, "coordination-kit.json"), "{");
    writeLink(secret, theirs);
    strange(3);
    expect(runs(join(secret, "src"), {}, "session", "list", "depot")).toBe(depot);
  });

  it("uses another workspace only when the command names it or belongs to it", async () => {
    const { depot, json, parent, runs, shop } = setup();
    const shared = workspace(join(parent, "shared"), "shared", STRANGER, false);
    const below = join(shared, "src");
    const ask = ["question", "open", "colour", "--title", "Which?"];
    const answer = ["question", "answer", "colour", "--text", "Blue"];
    expect((await json(depot, claude(DESK), ...ask)).code).toBe(EXIT_OK);
    const sent = await json(depot, {}, "msg", "send", "--to", "depot", "--body", "Ready.");
    const { id } = sent.json!.message as { id: string };
    expect(runs(below, {}, "session", "list", "depot")).toBe(depot);
    expect(runs(below, claude(SHOP), "msg", "list")).toBe(shop);
    expect(runs(below, {}, "msg", "show", id)).toBe(depot);
    expect(runs(below, {}, ...answer)).toBe(depot);

    // Named with the option, so that nothing makes the workspace count below it.
    const state = process.env.XDG_STATE_HOME!;
    vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
    git(shared, "init", "-q");
    const named = await json(parent, claude(STRANGER), "--workspace", shared, ...ask);
    expect(named.code, named.err).toBe(EXIT_OK);
    rmSync(join(shared, ".git"), { recursive: true });
    vi.stubEnv("XDG_STATE_HOME", state);
    // The other workspaces have what is named too, so nothing may be taken from them.
    writeFixtureJson(join(shop, "coordination-kit.json"), {
      projects: { shared: { path: "." } },
      schema: 4,
    });
    for (const [argv, env] of [
      [["status"], {}],
      [["session", "list"], {}],
      [["work", "list"], {}],
      [["session", "list", "shared"], {}],
      [["msg", "send", "--to", "shared", "--body", "x"], {}],
      [["msg", "list"], claude(STRANGER)],
      [["msg", "list"], {}],
      [["msg", "show", STRANGER], {}],
      [answer, {}],
    ] as const) {
      expect(runs(below, env, ...argv)).toBeNull();
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await json(below, env, ...argv);
      expect([argv, code]).toEqual([argv, EXIT_REFUSED]);
      expect(err).toContain('"error":"workspace-required"');
      expect(err).toContain(shared);
    }
    // A copy of a workspace has its messages.
    const store = ".coordination-kit/coordination";
    cpSync(join(depot, store), join(shared, store), { force: true, recursive: true });
    expect(runs(below, {}, "msg", "close", id)).toBeNull();
  });
});

describe("a command about the calling session", () => {
  it("runs in the session's workspace from any folder", async () => {
    const { depot, json, parent, runs, shop } = setup();
    for (const cwd of [parent, depot, shop, join(shop, "src")]) {
      for (const argv of [
        ["msg", "list"],
        ["question", "open", "--title", "Which?"],
        ["session", "join"],
        ["session", "remove"],
        ["work", "take", "dp-0001"],
        ["work", "drop", "dp-0001"],
      ]) {
        expect(runs(cwd, claude(DESK), ...argv)).toBe(depot);
      }
    }
    expect((await json(shop, claude(DESK), "msg", "list")).json).toMatchObject({
      address: "depot",
    });
    // A command about a whole workspace, and one that names a project, are not about the session.
    expect(runs(shop, claude(DESK), "wake", "pause")).toBe(shop);
    expect(runs(shop, claude(DESK), "session", "remove", "shop")).toBe(shop);
    expect(runs(parent, claude(DESK), "wake", "pause")).toBeNull();
  });

  it("is refused for the operator and for a session that no workspace has", async () => {
    const { json, parent, shop } = setup();
    for (const argv of [
      ["msg", "list"],
      ["session", "remove"],
      ["session", "join"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await json(parent, {}, ...argv)).err).toContain('"error":"session-required"');
      for (const cwd of [parent, shop]) {
        // eslint-disable-next-line no-await-in-loop
        const { err } = await json(cwd, claude(STRANGER), ...argv);
        expect(err).toContain('"error":"caller-unbound"');
      }
    }
  });
});

describe("a command that names a message or question", () => {
  /** Send a message to `project` and return its ID. */
  async function sent(run: ReturnType<typeof setup>["json"], cwd: string, project: string) {
    const { err, json } = await run(cwd, {}, "msg", "send", "--to", project, "--body", "Ready.");
    expect(json, err).not.toBeNull();
    return (json!.message as { id: string }).id;
  }

  it("finds the workspace that has it, and closes the messages of one only", async () => {
    const { depot, json, parent, runs, shop } = setup();
    const [first, second, other] = [
      await sent(json, depot, "depot"),
      await sent(json, depot, "depot"),
      await sent(json, shop, "shop"),
    ];
    for (const cwd of [parent, depot, shop]) {
      expect(runs(cwd, {}, "msg", "show", first)).toBe(depot);
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await json(cwd, {}, "msg", "close", first, other);
      expect(code).toBe(EXIT_REFUSED);
      expect(JSON.parse(err)).toMatchObject({
        error: "workspace-ambiguous",
        workspaces: expect.arrayContaining([depot, shop]) as unknown,
      });
    }
    // One ID that no workspace has closes none.
    const unknown = await json(shop, {}, "msg", "close", first, STRANGER);
    expect(unknown.err).toContain('"error":"message-unknown"');
    const closed = await json(shop, {}, "msg", "close", first, second);
    expect(closed.code, closed.err).toBe(EXIT_OK);
    expect(closed.json).toMatchObject({ results: [{}, {}] });
    for (const cwd of [parent, shop]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await json(cwd, {}, "msg", "show", STRANGER)).err).toContain("message-unknown");
    }
  });

  it("says which workspace cannot be read, unless another has the message", async () => {
    const { depot, json, parent, runs, shop } = setup();
    const id = await sent(json, depot, "depot");
    const ask = ["question", "open", "colour", "--title", "Which?"];
    expect((await json(depot, claude(DESK), ...ask)).code).toBe(EXIT_OK);
    await sent(json, shop, "shop");
    const batches = join(shop, ".coordination-kit/coordination/journal/batches");
    for (const batch of readdirSync(batches)) {
      writeFileSync(join(batches, batch), "{");
    }
    const answer = ["question", "answer", "colour", "--text", "Blue"];
    expect(runs(parent, {}, "msg", "show", id)).toBe(depot);
    for (const argv of [["msg", "show", STRANGER], ["msg", "close", id, STRANGER], answer]) {
      // eslint-disable-next-line no-await-in-loop
      const { code, err } = await json(parent, {}, ...argv);
      expect(code).toBe(EXIT_REFUSED);
      expect(JSON.parse(err)).toMatchObject({ error: "workspace-unreadable", workspaces: [shop] });
      expect(err).toContain("name its workspace with --workspace");
    }
    // The current workspace has it.
    expect(runs(depot, {}, ...answer)).toBe(depot);
  });

  it("answers a question of another workspace, and the current one's first", async () => {
    const { depot, json, parent, runs, shop } = setup();
    const open = ["question", "open", "colour", "--title", "Which?"];
    expect((await json(depot, claude(DESK), ...open)).code).toBe(EXIT_OK);
    expect(runs(shop, {}, "question", "answer", "colour", "--text", "Blue")).toBe(depot);
    expect(runs(parent, {}, "question", "cancel", "colour", "--reason", "x")).toBe(depot);
    expect((await json(shop, claude(SHOP), ...open)).code).toBe(EXIT_OK);
    expect(runs(shop, {}, "question", "answer", "colour", "--text", "Blue")).toBe(shop);
    const several = await json(parent, {}, "question", "answer", "colour", "--text", "Blue");
    expect(several.err).toContain('"error":"workspace-ambiguous"');
    const answered = await json(depot, {}, "question", "answer", "colour", "--text", "Blue");
    expect(answered.code, answered.err).toBe(EXIT_OK);
  });
});
