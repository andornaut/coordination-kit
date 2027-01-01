import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { expect, it, vi } from "vitest";

import { runningClient } from "../adapters/claude/testFixture.ts";
import { pinnedCli } from "../cli.ts";
import { EXIT_OK } from "../core/cli/io.ts";
import { workspaceRoots, workspacesOf } from "../core/configuration/findWorkspace.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { scratchDirectory, TEST_CLOCK, writeFixtureJson } from "../core/testFixtures.ts";
import { fakePiRoam } from "../launch/testing/piRoam.ts";
import { readWorkspaceSettings } from "../launch/workspaceSettings.ts";
import { readRegistry } from "../registry/store.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { Store } from "../store/db.ts";
import { type ReasonedStoreError, StoreError } from "../store/types.ts";
import { type CliRun, runCli } from "../testCli.ts";
import { moveProjects } from "./move.ts";
import { workspaceMoveText } from "./sessionText.ts";
import type { InitPorts } from "./setup/pin.ts";
import { moveWorkspace } from "./workspaceMove.ts";

const [OPS, BUILD, REVIEW] = ["1", "2", "3"].map(
  (digit) => `00000000-0000-4000-8000-00000000000${digit}`,
) as [string, string, string];
const ENV = { HOME: "/nonexistent/fixture", PATH: process.env.PATH };
const KIT = "@andornaut/coordination-kit";
const ARCHIVE = "https://example.invalid/v9.8.7/coordination-kit-9.8.7.tgz";

/** Commands from `cwd`, which finds its workspace itself. */
const at =
  (cwd: string, conversation?: string) =>
  (...argv: string[]) =>
    runCli(cwd, { ...ENV, CLAUDE_CODE_SESSION_ID: conversation }, ["--format=json", ...argv]);

async function ok(run: Promise<CliRun>): Promise<Record<string, unknown>> {
  const { code, err, json } = await run;
  expect(code, err).toBe(EXIT_OK);
  return json!;
}

function repository(path: string): void {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: path });
  writeFileSync(join(path, ".gitignore"), "/.coordination-kit/\n/node_modules/\n");
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The workspace `old`, which is the project ops, with the projects shop and kit. */
async function workspace() {
  const base = realpathSync(scratchDirectory("ck-workspace-move-"));
  const [old, shop, kit] = ["old", "shop", "kit"].map((name) => join(base, name)) as [
    string,
    string,
    string,
  ];
  [old, shop, kit].forEach(repository);
  writeFixtureJson(join(old, "coordination-kit.json"), {
    launch: { mode: "bypass" },
    projects: {
      kit: { instructionsRoot: "../kit/docs/roles", path: "../kit" },
      ops: { path: "." },
      shop: { defaultRole: "build", path: "../shop", roles: ["build", "review"] },
    },
    schema: 4,
  });
  write(join(old, "docs/roles/build.md"), "# Build\n");
  write(join(old, "docs/roles/review.md"), "# Review\n");
  await ok(at(old)("init"));
  registerSessions(loadLayout(old), [
    { address: "ops", conversation: OPS },
    { address: "shop/build", conversation: BUILD },
    { address: "shop/review", conversation: REVIEW },
  ]);
  const send = async (from: string, to: string, body: string) =>
    ((await ok(at(old, from)("msg", "send", "--to", to, "--body", body))).message as { id: string })
      .id;
  const closed = await send(OPS, "shop/build", "Old history.");
  await ok(at(old, BUILD)("msg", "list"));
  await ok(at(old, BUILD)("msg", "close", closed));
  const unread = await send(OPS, "shop/build", "Unread.");
  await ok(
    at(old, BUILD)("question", "open", "--text", "Ship?", "--option", "Yes", "--option", "No"),
  );
  write(
    join(shop, "docs/work/sh-0001.md"),
    "---\nid: sh-0001\ntitle: Shelf\nstatus: approved\napproved: user, 2026-12-29\n---\n\n## Scope\n\nBuild it.\n",
  );
  git(shop, "add", "docs");
  git(shop, "commit", "--quiet", "--message", "Add sh-0001");
  await ok(at(shop, BUILD)("work", "take", "sh-0001"));
  const act = join(old, ".coordination-kit/launch/session-frontends", `${BUILD}.act.json`);
  write(act, '"stopped"\n');
  utimesSync(act, 1_700_000_000, 1_700_000_000);
  return { base, closed, kit, old, shop, unread };
}

const PORTS: InitPorts = {
  install: () => expect.unreachable("no install"),
  launch: {},
  version: "9.8.7",
};
function installKit(root: string): void {
  write(join(root, "node_modules", KIT, "package.json"), '{"version":"9.8.7"}\n');
  write(join(root, "node_modules", KIT, "dist/cli.js"), "");
}
const move = (
  root: string,
  to: string,
  { ports = PORTS, wrote }: { ports?: InitPorts; wrote?: (step: string) => void } = {},
) =>
  moveWorkspace(
    { clock: TEST_CLOCK, cwd: root, env: ENV, layout: loadLayout(root) },
    to,
    ports,
    wrote,
  );

const refusal = async (run: Promise<unknown>) => {
  const error = await run.then(
    () => expect.unreachable("not refused"),
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(StoreError);
  const { code, reason } = error as ReasonedStoreError;
  return `${code}: ${reason}`;
};

/** The text of every file below `folder`, without those of Git and locks. */
const files = (folder: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.endsWith(".lock"))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => !path.includes("/.git/"))
      .sort()
      .map((path) => [path, readFileSync(path, "utf8")]),
  );

/** Everything that the workspace of `workspace()` has, wherever it is. */
async function expectWhole(
  root: string,
  { closed, kit, old, shop, unread }: Awaited<ReturnType<typeof workspace>>,
) {
  const layout = loadLayout(root);
  expect(readRegistry(layout).sessions.map(({ conversation }) => conversation)).toEqual([
    OPS,
    BUILD,
    REVIEW,
  ]);
  await ok(at(root)("store", "verify"));
  expect(JSON.stringify(await ok(at(root)("msg", "history")))).toContain(closed);
  expect(JSON.stringify(await ok(at(root)("msg", "show", closed)))).toContain("Old history.");
  // The checkouts lead there, and the sessions have the same roles and rights.
  for (const checkout of [old, shop, kit]) {
    expect(workspacesOf(checkout)).toEqual([root]);
  }
  expect(JSON.stringify(await ok(at(shop, BUILD)("msg", "list", "--peek")))).toContain(unread);
  expect((await ok(at(old, OPS)("question", "list"))).questions).toHaveLength(1);
  expect((await at(shop, BUILD)("project", "remove", "kit")).err).toContain("caller-unauthorized");
  const act = join(root, ".coordination-kit/launch/session-frontends", `${BUILD}.act.json`);
  expect(statSync(act).mtimeMs).toBe(1_700_000_000_000);
  expect(await ok(at(shop, BUILD)("work", "show", "shop:sh-0001"))).toMatchObject({
    assignee: { conversation: BUILD, session: "shop-build" },
  });
  expect(existsSync(join(root, ".coordination-kit/arriving"))).toBe(false);
  expect(existsSync(join(root, ".coordination-kit/workspace-arriving.json"))).toBe(false);
  expect(existsSync(join(root, ".coordination-kit/workspace-move.json"))).toBe(false);
}

const STEPS = [
  "arrival",
  "folder",
  "kit",
  "copy",
  "switch",
  "state",
  "configuration",
  "checkouts",
  "delivery",
  "old state",
  "old configuration",
] as const;

it("names each step of a move", async () => {
  const { base, old } = await workspace();
  const steps: string[] = [];
  await move(old, join(base, "new"), { wrote: (step) => steps.push(step) });
  expect(steps).toEqual(STEPS);
});

it("names the tmux sessions after the new root", async () => {
  const { base, old } = await workspace();
  const to = join(base, "new");
  expect(readWorkspaceSettings(old).tmuxSessionSuffix).toBe("ops");
  await move(old, to);
  expect(readWorkspaceSettings(to).tmuxSessionSuffix).toBe("new");
});

/** Move the workspace at `old` to `to`, and end the process after the step `stopped`. */
const interrupted = (old: string, to: string, stopped: (typeof STEPS)[number], ports?: InitPorts) =>
  expect(
    move(old, to, {
      ...(ports === undefined ? {} : { ports }),
      wrote: (step) => {
        if (step === stopped) {
          throw new Error("interrupted");
        }
      },
    }),
  ).rejects.toThrow("interrupted");

it.each(STEPS)("finishes a move that stopped after the step %s", async (stopped) => {
  const fixture = await workspace();
  const { base, old, shop, unread } = fixture;
  const to = join(base, "new");
  await interrupted(old, to, stopped);
  const switched = STEPS.indexOf(stopped) >= STEPS.indexOf("switch");
  if (switched) {
    if (existsSync(join(old, "coordination-kit.json"))) {
      const sent = await at(old)("msg", "send", "--to", "ops", "--body", "Between.");
      expect(sent.err).toContain("move-pending");
    }
    const elsewhere = await at(shop)("workspace", "move", join(base, "other"));
    expect(elsewhere.err).toContain(`finish it first: workspace move ${to}`);
  } else {
    // The old workspace works as before, and what it gets goes along.
    await ok(at(old)("msg", "send", "--to", "ops", "--body", "Between."));
    expect(JSON.stringify(await ok(at(shop, BUILD)("msg", "list", "--peek")))).toContain(unread);
  }
  // The checkout of a project leads to the new workspace once its link is changed.
  expect((await ok(at(shop)("workspace", "move", to))).resumed).toBe(switched);
  await expectWhole(to, fixture);
  const inbox = JSON.stringify(await ok(at(old, OPS)("msg", "list", "--peek")));
  expect(inbox.includes("Between.")).toBe(!switched);
  expect(existsSync(join(old, "coordination-kit.json"))).toBe(false);
});

it("finishes from an old root that is no project, whose configuration is gone", async () => {
  const base = realpathSync(scratchDirectory("ck-workspace-move-"));
  const [old, shop, to] = [join(base, "old"), join(base, "shop"), join(base, "new")];
  [old, shop].forEach(repository);
  writeFixtureJson(join(old, "coordination-kit.json"), {
    projects: { shop: { path: "../shop" } },
    schema: 4,
  });
  await ok(at(old)("init"));
  await interrupted(old, to, "old configuration");

  // The plan chooses the CLI that runs only while the new folder names this one.
  const cli = join(to, "node_modules", KIT, "dist/cli.js");
  installKit(to);
  const entry = join(base, "calling.js");
  write(entry, "");
  const chosen = () => pinnedCli({ cwd: old, entry, env: ENV }, ["workspace", "move", to]);
  expect(chosen()).toEqual({ pinned: cli, root: to });
  const marker = join(to, ".coordination-kit/workspace-arriving.json");
  const named = readFileSync(marker, "utf8");
  for (const other of [undefined, { from: shop, schema: 1 }]) {
    rmSync(marker);
    if (other !== undefined) {
      writeFixtureJson(marker, other);
    }
    expect(chosen()).toBeUndefined();
    writeFileSync(marker, named);
  }
  const plan = join(old, ".coordination-kit/workspace-move.json");
  const planned = readFileSync(plan, "utf8");
  writeFixtureJson(plan, { to });
  expect(chosen()).toBeUndefined();
  writeFileSync(plan, planned);

  expect(await ok(at(old)("workspace", "move", to))).toMatchObject({
    resumed: true,
    workspace: to,
  });
  expect(readdirSync(join(old, ".coordination-kit"))).toEqual([
    expect.stringMatching(/^retired-/u),
  ]);
});

it("does not finish in a folder that does not name the old root, whose configuration is there", async () => {
  const { base, old, shop } = await workspace();
  const to = join(base, "new");
  await interrupted(old, to, "switch");
  const marker = join(to, ".coordination-kit/workspace-arriving.json");
  const named = readFileSync(marker, "utf8");
  writeFixtureJson(marker, { from: shop, schema: 1 });
  const before = files(base);
  expect(await refusal(move(old, to))).toContain(`${marker} does not name ${old}`);
  expect(files(base)).toEqual(before);
  writeFileSync(marker, named);
  expect((await move(old, to)).resumed).toBe(true);
});

it("moves below a missing folder, whatever lies beside that one", async () => {
  const { base, old } = await workspace();
  write(join(base, "new"), "A file.\n");
  const to = join(base, "deep/new");
  expect((await move(old, to)).workspace).toBe(to);
});

it("does not finish while a session or the runner of the new workspace may run", async () => {
  const { base, old, shop } = await workspace();
  const to = join(base, "new");
  await interrupted(old, to, "configuration");
  const file = join(to, "coordination-kit.json");
  const text = readFileSync(file, "utf8");
  writeFixtureJson(file, { ...JSON.parse(text), launch: { delivery: { managed: true } } });
  const launch = { dk: () => ({ status: 0, stdout: "{}" }) };
  const before = files(base);
  await expect(move(old, to, { ports: { ...PORTS, launch } })).rejects.toMatchObject({
    code: "runner-unknown",
  });
  expect(files(base)).toEqual(before);
  writeFileSync(file, text);

  await runningClient(loadLayout(to), "shop-review");
  const running = files(base);
  for (const folder of [old, shop]) {
    // eslint-disable-next-line no-await-in-loop
    expect((await at(folder)("workspace", "move", to)).err).toContain("session-running");
  }
  expect(files(base)).toEqual(running);
});

it.each(["arriving", "arriving/coordination/journal", "arriving/registry.json"])(
  "keeps the old state when the new folder lost %s",
  async (lost) => {
    const { base, old } = await workspace();
    const to = join(base, "new");
    await interrupted(old, to, "switch");
    rmSync(join(to, ".coordination-kit", lost), { recursive: true });
    const before = files(base);
    expect(await refusal(move(old, to))).toContain(
      "has no whole copy of the store and the registry",
    );
    expect(files(base)).toEqual(before);
  },
);

it("finishes after the new workspace was used, but not pruned, and keeps the old registry", async () => {
  const fixture = await workspace();
  const { base, old } = fixture;
  const to = join(base, "new");
  await interrupted(old, to, "checkouts");
  const registry = readFileSync(join(old, ".coordination-kit/registry.json"), "utf8");
  const work = at(to, BUILD);
  await ok(work("work", "block", "shop:sh-0001", "--reason", "Waits", "--owner", "shop"));
  expect((await at(to)("store", "prune")).err).toContain("move-pending");
  // An instruction file that is gone meanwhile stops nothing.
  rmSync(join(old, "docs"), { recursive: true });
  const { retired } = await move(old, to);
  await expectWhole(to, fixture);
  await ok(at(to)("store", "prune"));
  expect(readFileSync(join(retired, ".coordination-kit/registry.old.json"), "utf8")).toBe(registry);
});

it("keeps the old state when a command made a folder of it again after the interruption", async () => {
  const fixture = await workspace();
  const { base, old } = fixture;
  const to = join(base, "new");
  await interrupted(old, to, "old state");
  const again = "launch/session-frontends/again.json";
  write(join(old, ".coordination-kit", again), "{}\n");
  const { retired } = await move(old, to);
  await expectWhole(to, fixture);
  const state = join(retired, ".coordination-kit");
  expect(existsSync(join(state, `launch/session-frontends/${BUILD}.act.json`))).toBe(true);
  expect(existsSync(join(state, again))).toBe(false);
});

it("does not write an instruction file through a link that was made meanwhile", async () => {
  const { base, old } = await workspace();
  const [to, outside] = [join(base, "new"), join(base, "outside")];
  await interrupted(old, to, "switch");
  mkdirSync(outside);
  symlinkSync(outside, join(to, "docs"));
  expect(await refusal(move(old, to))).toContain(`path-conflict: move ${join(to, "docs")} away`);
  expect(readdirSync(outside)).toEqual([]);
  rmSync(join(to, "docs"));
  expect((await move(old, to)).resumed).toBe(true);
});

it("has only the projects that the new workspace still has", async () => {
  const { base, kit, old } = await workspace();
  const to = join(base, "new");
  await interrupted(old, to, "checkouts");
  await ok(at(to)("project", "remove", "kit"));
  await move(old, to);
  expect(workspacesOf(kit)).toEqual([]);
});

it("starts in a folder whose state folder is still empty", async () => {
  const fixture = await workspace();
  const to = join(fixture.base, "new");
  mkdirSync(join(to, ".coordination-kit"), { recursive: true });
  await move(fixture.old, to);
  await expectWhole(to, fixture);
});

it("keeps the copy of another workspace that has not finished its move", async () => {
  const fixture = await workspace();
  const { base, old } = fixture;
  const [to, other] = [join(base, "new"), join(base, "other")];
  repository(other);
  await ok(at(other)("init"));
  await interrupted(old, to, "switch");
  const before = files(base);
  expect(await refusal(move(other, to))).toContain(
    `project-root-conflict: the workspace ${old} is moving there`,
  );
  expect(files(base)).toEqual(before);
  await move(old, to);
  await expectWhole(to, fixture);
});

it("refuses the writes of a store that was open before the move", async () => {
  const { base, old } = await workspace();
  const to = join(base, "new");
  const store = Store.forLayout({ clock: TEST_CLOCK, env: ENV }, loadLayout(old));
  const refusedWith = (code: string) =>
    expect(() => store.transaction(() => expect.unreachable("written"))).toThrow(code);
  await interrupted(old, to, "switch");
  refusedWith("move-pending");
  await move(old, to);
  refusedWith("config-conflict");
  expect(existsSync(join(old, ".coordination-kit/coordination"))).toBe(false);
});

it("moves to a new folder and back, and keeps each old state readable", async () => {
  const fixture = await workspace();
  const { base, kit, old } = fixture;
  const to = join(base, "deep/new");
  const there = await move(old, to);
  expect(there).toMatchObject({
    commit: ["coordination-kit.json", "docs/roles/build.md", "docs/roles/review.md"].map((name) =>
      join(to, name),
    ),
    coordinator: "ops",
    ignore: ["/.coordination-kit/"],
    project: "ops",
  });
  await expectWhole(to, fixture);
  const earlier = join(to, ".coordination-kit/launch/earlier-roots.json");
  expect(JSON.parse(readFileSync(earlier, "utf8"))).toEqual([old]);
  expect(JSON.parse(readFileSync(join(to, "coordination-kit.json"), "utf8"))).toEqual({
    coordinator: "ops",
    launch: { mode: "bypass" },
    projects: {
      kit: { instructionsRoot: "../../kit/docs/roles", path: "../../kit" },
      ops: { path: "../../old" },
      shop: { defaultRole: "build", path: "../../shop", roles: ["build", "review"] },
    },
    schema: 4,
  });
  // Git ignores the store although the kit writes no .gitignore.
  expect(execFileSync("git", ["status", "--porcelain"], { cwd: to, encoding: "utf8" })).toBe(
    "?? coordination-kit.json\n?? docs/\n",
  );
  expect(existsSync(join(to, ".gitignore"))).toBe(false);
  expect(readdirSync(join(old, ".coordination-kit")).sort()).toEqual([
    there.retired.split("/").at(-1),
  ]);
  const retired = await ok(at(base)("--workspace", there.retired, "msg", "history"));
  expect(JSON.stringify(retired)).toContain(fixture.closed);
  expect(workspaceRoots()).toContain(to);
  expect(workspaceRoots()).not.toContain(old);
  expect((await at(to)("project", "remove", "ops")).err).toContain("coordinator-protected");

  await ok(at(kit)("msg", "send", "--to", "ops", "--body", "Sent there."));
  await move(to, old);
  await expectWhole(old, fixture);
  // The old root is a workspace again.
  expect((await ok(at(old)("session", "list"))).earlierRoots).toEqual([to]);
  expect(JSON.stringify(await ok(at(old, OPS)("msg", "list", "--peek")))).toContain("Sent there.");
  expect(loadLayout(old).config.projects).toMatchObject({
    kit: { path: "../kit" },
    ops: { path: "." },
  });
});

it("counts the file that names the old root as none once the move is complete", async () => {
  const { base, old } = await workspace();
  const to = join(base, "new");
  await move(old, to);
  const marker = join(to, ".coordination-kit/workspace-arriving.json");
  writeFixtureJson(marker, { from: old, schema: 1 });
  const again = join(old, "coordination-kit.json");
  writeFixtureJson(again, { projects: {}, schema: 4 });
  await ok(at(to)("store", "prune"));
  rmSync(again);

  await move(to, old);
  expect(existsSync(marker)).toBe(false);
});

it("moves back to a folder that still has the plan of the move away from it", async () => {
  const fixture = await workspace();
  const { base, old } = fixture;
  const to = join(base, "new");
  await interrupted(old, to, "old configuration");
  // After a power failure, or when the user deletes it: without this file, nothing finishes the first move.
  rmSync(join(to, ".coordination-kit/workspace-arriving.json"));
  await move(to, old);
  await expectWhole(old, fixture);
});

it("names the copies of instructions whose folder is written through the parent of the root", async () => {
  const { base, old } = await workspace();
  const file = join(old, "coordination-kit.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.instructionsRoot = "../old/docs/shared";
  config.projects.shop.instructionsRoot = "../old/docs/roles";
  writeFixtureJson(file, config);
  write(join(old, "docs/shared/ops.md"), "# Ops\n");
  const to = join(base, "deep/new");
  const { copied } = await move(old, to);
  expect([...copied].sort()).toEqual(
    ["roles/build.md", "roles/review.md", "shared/ops.md"].map((name) => join(to, "docs", name)),
  );
  expect(loadLayout(to).config).toMatchObject({
    instructionsRoot: "docs/shared",
    projects: { shop: { instructionsRoot: "docs/roles" } },
  });
});

it("names a local archive of a kit by its path from the new folder", async () => {
  const { base, old } = await workspace();
  const to = join(base, "deep/er/new");
  mkdirSync(join(base, "deep/er"), { recursive: true });
  const absolute = "file:/archives/delivery-kit.tgz";
  writeFixtureJson(join(old, "package.json"), {
    devDependencies: { "@andornaut/delivery-kit": absolute, [KIT]: "file:../kit.tgz" },
  });
  await move(old, to, { ports: { ...PORTS, install: installKit } });
  expect(JSON.parse(readFileSync(join(to, "package.json"), "utf8"))).toMatchObject({
    devDependencies: { "@andornaut/delivery-kit": absolute, [KIT]: "file:../../../kit.tgz" },
  });
});

it("moves to a project and installs the kits that the old folder pins", async () => {
  const fixture = await workspace();
  const { kit, old, shop } = fixture;
  const pins = { "@andornaut/delivery-kit": "9.0.0", [KIT]: ARCHIVE };
  writeFixtureJson(join(old, "package.json"), { devDependencies: { other: "1.0.0", ...pins } });
  writeFixtureJson(join(shop, "package.json"), { dependencies: { left: "1.0.0" }, name: "shop" });
  const install = vi.fn(installKit);
  const moved = await move(old, shop, { ports: { ...PORTS, install } });
  expect(install.mock.calls.map(([root]) => root)).toEqual([shop]);
  expect(moved).toMatchObject({ ignore: ["/.delivery-kit/"], kit: "9.8.7" });
  expect(moved.commit).toContain(join(shop, "package-lock.json"));
  expect(JSON.parse(readFileSync(join(shop, "package.json"), "utf8"))).toEqual({
    dependencies: { left: "1.0.0" },
    devDependencies: pins,
    name: "shop",
  });
  expect(loadLayout(shop).config.projects).toMatchObject({ shop: { path: "." } });
  // The project at the new folder does not administer the workspace.
  expect((await at(shop, BUILD)("project", "remove", "kit")).err).toContain("caller-unauthorized");
  await ok(at(old, OPS)("project", "remove", "kit"));
  expect(workspacesOf(kit)).toEqual([]);
});

it("installs the kits of a workspace that uses the user's command only for Delivery Kit", async () => {
  const { base, old } = await workspace();
  const file = join(old, "coordination-kit.json");
  writeFixtureJson(file, { ...JSON.parse(readFileSync(file, "utf8")), kit: "path" });
  const delivery = { "@andornaut/delivery-kit": "9.0.0" };
  writeFixtureJson(join(old, "package.json"), { devDependencies: delivery });
  expect(await refusal(move(old, join(base, "none")))).toContain("kit-missing");
  expect(existsSync(join(base, "none"))).toBe(false);

  const pins = { ...delivery, [KIT]: ARCHIVE };
  writeFixtureJson(join(old, "package.json"), { devDependencies: pins });
  const to = join(base, "new");
  const moved = await move(old, to, { ports: { ...PORTS, install: installKit } });
  expect(moved.kit).toBe("9.8.7");
  expect(JSON.parse(readFileSync(join(to, "package.json"), "utf8"))).toMatchObject({
    devDependencies: pins,
  });

  // Without Delivery Kit the pin is not used, and stays.
  writeFixtureJson(join(to, "package.json"), { devDependencies: { [KIT]: ARCHIVE } });
  expect((await move(to, join(base, "newer"))).kit).toBeNull();
});

it("leaves the old workspace as it was when the kit cannot be installed", async () => {
  const { base, old } = await workspace();
  writeFixtureJson(join(old, "package.json"), { devDependencies: { [KIT]: ARCHIVE } });
  const before = files(old);
  const install = () => {
    throw new Error("no network");
  };
  const to = join(base, "new");
  await expect(move(old, to, { ports: { ...PORTS, install } })).rejects.toThrow("no network");
  const withoutCli = (root: string) => {
    installKit(root);
    rmSync(join(root, "node_modules", KIT, "dist/cli.js"));
  };
  await expect(move(old, to, { ports: { ...PORTS, install: withoutCli } })).rejects.toThrow(
    "npm install added no Coordination Kit",
  );
  expect(files(old)).toEqual(before);
  await ok(at(old)("msg", "send", "--to", "ops", "--body", "Still here."));

  // A rerun takes what the first one made there, and nothing else.
  write(join(to, "notes.md"), "Mine.\n");
  expect(await refusal(move(old, to))).toContain("has files and is no project of the workspace");
  rmSync(join(to, "notes.md"));
  expect((await move(old, to, { ports: { ...PORTS, install: installKit } })).kit).toBe("9.8.7");
});

/** The CLI of a Delivery Kit that knows `workspace move`, without its question to this kit. */
const DELIVERY = `
const { existsSync, renameSync } = require("node:fs");
const [to, , from, dryRun] = process.argv.slice(6);
const [state, target] = [from, to].map((root) => root + "/.delivery-kit");
const moved = existsSync(state);
if (moved && existsSync(target)) {
  console.error(JSON.stringify({ error: "state-conflict", reason: target + " has other contents" }));
  process.exit(3);
}
if (moved && dryRun === undefined) renameSync(state, target);
const warnings = [{ code: "service-old-path", message: "Disable the old service." }];
console.log(JSON.stringify({ schema: 1, from, workspace: to, moved, dryRun: dryRun !== undefined, warnings }));
`;

/** The workspace of `workspace()` with a paused project in Delivery Kit. */
async function delivering() {
  const fixture = await workspace();
  const { base, old } = fixture;
  const name = "@andornaut/delivery-kit";
  writeFixtureJson(join(old, "package.json"), {
    devDependencies: { [KIT]: ARCHIVE, [name]: "0.38.0" },
  });
  const install = (root: string) => {
    installKit(root);
    const copy = join(root, "node_modules", name);
    write(join(copy, "cli.js"), DELIVERY);
    writeFixtureJson(join(copy, "package.json"), {
      bin: { "delivery-kit": "cli.js" },
      name,
      version: "0.38.0",
    });
  };
  install(old);
  write(join(old, ".delivery-kit/paused.json"), "{}\n");
  const ports = { ...PORTS, install };
  return { ...fixture, ports, to: join(base, "new") };
}
const paused = (root: string) => existsSync(join(root, ".delivery-kit/paused.json"));

it.each(["checkouts", "delivery"] as const)(
  "takes the state of Delivery Kit along when the move stopped after the step %s",
  async (stopped) => {
    const { old, ports, to } = await delivering();
    await interrupted(old, to, stopped, ports);
    expect([paused(old), paused(to)]).toEqual([stopped === "checkouts", stopped !== "checkouts"]);
    expect(await move(old, to, { ports })).toMatchObject({
      deliveryState: "moved",
      ignore: ["/.coordination-kit/", "/node_modules/", "/.delivery-kit/"],
      resumed: true,
      warnings: [{ code: "service-old-path", message: "Disable the old service." }],
    });
    expect([paused(old), paused(to)]).toEqual([false, true]);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: to, encoding: "utf8" })).toBe(
      "?? coordination-kit.json\n?? docs/\n?? package.json\n",
    );
  },
);

it("refuses before the first change what Delivery Kit refuses", async () => {
  const { base, old, ports, shop } = await delivering();
  write(join(shop, ".delivery-kit/other.json"), "{}\n");
  const before = files(base);
  await expect(move(old, shop, { ports })).rejects.toMatchObject({
    code: "state-conflict",
    message: `${shop}/.delivery-kit has other contents`,
  });
  expect(files(base)).toEqual(before);
});

it("stays unfinished until Delivery Kit has moved its state", async () => {
  const { old, ports, to } = await delivering();
  const conflict = join(to, ".delivery-kit/other.json");
  const failed = move(old, to, {
    ports,
    wrote: (step) => {
      if (step === "checkouts") {
        write(conflict, "{}\n");
      }
    },
  });
  const reason = await refusal(failed);
  expect(reason).toContain(`then repeat workspace move ${to}: `);
  expect(reason).toMatch(/^move-pending: .* \(state-conflict\)$/u);
  expect(existsSync(join(old, "coordination-kit.json"))).toBe(true);
  // Its runner would make other state there.
  expect((await at(to)("session", "start")).err).toContain("move-pending");
  rmSync(dirname(conflict), { recursive: true });
  expect((await move(old, to, { ports })).deliveryState).toBe("moved");
  expect(paused(to)).toBe(true);
});

it("leaves the state of a Delivery Kit that is not installed, and says so", async () => {
  const { old, ports, to } = await delivering();
  rmSync(join(old, "node_modules/@andornaut/delivery-kit"), { recursive: true });
  const moved = await move(old, to, { ports });
  expect(moved).toMatchObject({ deliveryState: "stayed", warnings: [] });
  expect(paused(old)).toBe(true);
  const text = workspaceMoveText(moved);
  expect(text).toContain(`stays in ${old}/.delivery-kit`);
  expect(text).toContain(`delivery-kit workspace move ${to} --workspace ${old}`);
});

/** The workspace of `workspace()` with a stopped Pi Roam session. */
async function roaming() {
  const { base, kit, old } = await workspace();
  registerSessions(loadLayout(old), [{ address: "ops", conversation: OPS, harness: "pi-roam" }]);
  const { piRoam, roam } = fakePiRoam();
  return { kit, old, ports: { ...PORTS, launch: { piRoam } }, roam, to: join(base, "new") };
}

it("lets the Pi Roam project follow, again after an interruption", async () => {
  const { kit, old, ports, roam } = await roaming();
  await interrupted(old, kit, "configuration", ports);
  expect(roam.asked).toEqual([]);
  expect(await move(old, kit, { ports })).toMatchObject({ resumed: true, warnings: [] });
  expect(roam.asked).toEqual([{ folder: kit, from: old, op: "project", project: "kit" }]);
});

it("moves when the Pi Roam project cannot follow, and says what to change", async () => {
  const { old, ports, roam, to } = await roaming();
  roam.found = false;
  const moved = await move(old, to, { ports });
  expect(moved.warnings).toMatchObject([{ code: "pi-roam-project-not-changed" }]);
  const text = workspaceMoveText(moved);
  expect(text).toContain("the server has none");
  expect(text).toContain(`give it the name new and in its Session defaults the folder ${to}`);
  expect(existsSync(join(old, "coordination-kit.json"))).toBe(false);
});

it("copies no state to a folder whose .gitignore takes it back into Git", async () => {
  const { base, old } = await workspace();
  const before = files(old);
  const to = join(base, "new");
  write(join(to, ".gitignore"), "!/.coordination-kit/\n");
  expect(await refusal(move(old, to))).toContain("state-not-ignored");
  expect(files(old)).toEqual(before);
  expect(existsSync(join(to, ".coordination-kit/arriving/coordination"))).toBe(false);
});

it("refuses without a change", async () => {
  const { base, kit, old, shop } = await workspace();
  const [other, full, stranger] = ["other", "full", "stranger"].map((name) => join(base, name)) as [
    string,
    string,
    string,
  ];
  [other, full, stranger].forEach(repository);
  await ok(at(other)("init"));
  await ok(at(other)("project", "add", stranger));
  write(join(full, "README.md"), "Full.\n");
  git(shop, "worktree", "add", join(base, "linked"));
  const layout = loadLayout(old);

  const refused = async (to: string, expected: string) => {
    const before = files(base);
    expect(await refusal(move(old, to))).toContain(expected);
    expect(files(base)).toEqual(before);
  };
  await refused(old, `move-blocked: the workspace is in ${old} already`);
  await refused(other, `project-root-conflict: ${other} is a workspace`);
  await refused(stranger, `is a project of the workspace ${other}`);
  await refused(join(full, "README.md"), "is no folder");
  await refused(full, "has files and is no project of the workspace");
  await refused(join(shop, "inside"), `is inside the repository ${shop}`);
  await refused(join(base, "linked"), "checkout-not-primary");

  const instructions = join(old, "docs/roles/build.md");
  const kept = readFileSync(instructions, "utf8");
  rmSync(instructions);
  mkdirSync(instructions);
  await refused(join(base, "elsewhere"), `path-conflict: ${instructions} is no file`);
  rmSync(instructions, { recursive: true });
  write(instructions, kept);
  write(join(shop, "docs/roles/build.md"), "# Another\n");
  await refused(shop, "instructions-conflict");
  rmSync(join(shop, "docs/roles"), { recursive: true });
  write(join(shop, "docs/roles"), "A file.\n");
  await refused(shop, `path-conflict: move ${join(shop, "docs/roles")} away`);
  rmSync(join(shop, "docs/roles"));
  symlinkSync(join(full, ".git"), join(shop, "docs/roles"));
  await refused(shop, `path-conflict: move ${join(shop, "docs/roles")} away`);
  const linked = join(base, "elsewhere");
  mkdirSync(linked);
  mkdirSync(join(base, "outside"));
  symlinkSync(join(base, "outside"), join(linked, ".coordination-kit"));
  await refused(linked, `path-conflict: move ${join(linked, ".coordination-kit")} away`);
  const unused = join(base, "unused");
  mkdirSync(join(unused, ".coordination-kit/arriving"), { recursive: true });
  await refused(unused, "has files and is no project of the workspace");
  mkdirSync(join(kit, ".coordination-kit/arriving"), { recursive: true });
  await refused(kit, "path-conflict");
  rmSync(join(kit, ".coordination-kit/arriving"), { recursive: true });
  write(join(kit, ".coordination-kit/launch/x.json"), "{}\n");
  await refused(kit, "path-conflict");

  writeFixtureJson(join(kit, "package.json"), { name: KIT });
  await refused(kit, 'set "kit": "path" in');

  const to = join(base, "new");
  await runningClient(layout, "shop-review");
  await refused(to, "which goes along: shop/review");
});

it("refuses while the delivery runner may run", async () => {
  const { base, old } = await workspace();
  const file = join(old, "coordination-kit.json");
  const config = JSON.parse(readFileSync(file, "utf8")) as object;
  writeFixtureJson(file, { ...config, launch: { delivery: { managed: true } } });
  const before = files(base);
  const launch = { dk: () => ({ status: 0, stdout: "{}" }) };
  await expect(move(old, join(base, "new"), { ports: { ...PORTS, launch } })).rejects.toMatchObject(
    { code: "runner-unknown" },
  );
  expect(files(base)).toEqual(before);
});

it("refuses while projects are still arriving from another workspace", async () => {
  const { base, old } = await workspace();
  const [other, extra] = ["other", "extra"].map((name) => join(base, name)) as [string, string];
  [other, extra].forEach(repository);
  await ok(at(other)("init"));
  await ok(at(other)("project", "add", extra));
  const context = { clock: TEST_CLOCK, env: ENV, layout: loadLayout(old) };
  await expect(
    moveProjects(context, loadLayout(other), ["extra"], (step) => {
      if (step === "target journal") {
        throw new Error("interrupted");
      }
    }),
  ).rejects.toThrow("interrupted");
  expect(await refusal(move(old, join(base, "new")))).toContain(
    `move-pending: finish it first in ${old}: project add ${extra} --move`,
  );
  expect(existsSync(join(base, "new"))).toBe(false);
});

it("tells what moved, what to commit and what to run", async () => {
  const { base, old } = await workspace();
  const to = join(base, "new");
  const { code, err, out } = await runCli(old, ENV, ["workspace", "move", "../new"]);
  expect(code, err).toBe(EXIT_OK);
  const retired = readdirSync(join(old, ".coordination-kit")).find((name) =>
    name.startsWith("retired-"),
  );
  expect(out).toBe(
    [
      `Moved the workspace from ${old} to ${to}`,
      `Copied ${to}/docs/roles/build.md`,
      `Copied ${to}/docs/roles/review.md`,
      `${old} is the project ops of the workspace now`,
      "ops stays the coordinator: project remove refuses it until coordinator names another project",
      `The old state is in ${old}/.coordination-kit/${retired}: delete it when you no longer want it`,
      `Add /.coordination-kit/ to ${to}/.gitignore`,
      `Next: commit ${to}/coordination-kit.json, ${to}/docs/roles/build.md, ${to}/docs/roles/review.md ` +
        `and the removal of ${old}/coordination-kit.json, then run:`,
      `    coordination-kit --workspace ${to} check`,
      `    coordination-kit --workspace ${to} session start`,
      "",
    ].join("\n"),
  );
  // The report of the way back names the workspace where it is now.
  const back = await ok(at(to)("workspace", "move", old));
  expect(Object.keys(back).slice(0, 2)).toEqual(["schema", "workspace"]);
  expect(back).toMatchObject({ from: to, workspace: old });
});
