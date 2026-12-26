import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { type AppWork, readWork } from "./appWork.ts";
import { readWorkList, type WorkItem } from "./coordinationCli.ts";
import type { AppDelivery } from "./delivery/deliveryRunner.ts";
import { printReport } from "./report.ts";
import { runStatus } from "./status.ts";
import { command, parseCommand } from "./testing/command.ts";
import { crew } from "./testing/coordinationKit.ts";
import { codes, emptyRoot, workspace } from "./testing/workspace.ts";
import type { Ports } from "./types.ts";

const item: WorkItem = {
  id: "ada-0002",
  app: "ada",
  title: "Faster map",
  milestone: "in-progress",
  blocked: true,
  session: "ada-tech",
};

/** A repository whose main has a commit for each of SUBJECTS. */
function repository(t: TestContext, ...subjects: string[]) {
  const checkout = realpathSync(emptyRoot(t));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-C", checkout, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args],
      { encoding: "utf8" },
    ).trim();
  const commit = (subject: string): string => {
    git("commit", "-q", "--allow-empty", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const shas = subjects.map(commit);
  return { checkout, commit, git, shas };
}

const read = (checkout: string, main: string, deliveries: AppDelivery[] | null = []) =>
  readWork(
    {
      apps: [
        { app: "ada", checkout, main, reason: null },
        { app: "eve", checkout, main, reason: null },
      ],
      items: [item, { ...item, id: "eve-0001", app: "eve" }],
      storeRead: true,
    },
    ["ada"],
    deliveries,
  );

const delivered = (lastDeployedSha: string | null): AppDelivery => ({
  app: "ada",
  deliveryMode: "scheduled",
  initialEnabled: true,
  desiredState: "enabled",
  nextDelivery: "2026-12-26T00:00:00Z",
  outcome: { pushSha: "a".repeat(40), ci: "success", deployment: "success", lastDeployedSha },
});

test("the newest tag of main is live, whether it is annotated or not, and later commits ship next", (t) => {
  const { checkout, commit, git, shas } = repository(t, "One", "Two");
  git("tag", "-a", "-m", "First", "v1", shas[0]!);
  const main = commit("Three");
  const annotated = read(checkout, main);
  assert.deepEqual(annotated.problems, []);
  // Only the selected app is read, with its own items.
  assert.deepEqual(
    annotated.work.map(({ app, items }) => [app, items]),
    [["ada", [item]]],
  );
  assert.deepEqual(
    [annotated.work[0]!.live?.commit, annotated.work[0]!.live?.tag, annotated.work[0]!.shipsNext],
    [shas[0], "v1", ["Three", "Two"]],
  );
  // A tag on a branch that is not merged is not live.
  git("switch", "-q", "-c", "side");
  commit("Side");
  git("tag", "v3");
  assert.equal(read(checkout, main).work[0]!.live?.tag, "v1");
});

test("the deployed commit is live before any tag, and is unknown when Delivery Kit could not tell", (t) => {
  const { checkout, git, shas } = repository(t, "One", "Two");
  git("tag", "v2");
  const main = shas[1]!;
  const [work] = read(checkout, main, [delivered(shas[0]!)]).work;
  assert.deepEqual(work!.live, { commit: shas[0], tag: null, at: null });
  assert.deepEqual([work!.shipsNext, work!.nextDelivery], [["Two"], "2026-12-26T00:00:00Z"]);
  const [unknown] = read(checkout, main, null).work;
  assert.ok(!("live" in unknown!));
  assert.equal(unknown!.shipsNext, null);
  // The deployed commit can be missing in the checkout.
  const missing = read(checkout, main, [delivered("b".repeat(40))]);
  assert.deepEqual([missing.work, codes(missing)], [[], ["work-unavailable"]]);
});

test("branches are those with commits that main lacks or with their own worktree", (t) => {
  const { checkout, commit, git, shas } = repository(t, "One");
  git("branch", "merged");
  git("switch", "-q", "-c", "ahead");
  commit("Ahead");
  git("switch", "-q", "main");
  const worktree = join(checkout, "new");
  git("worktree", "add", "-q", "-b", "new", worktree);
  const [{ branches, live, shipsNext }] = read(checkout, shas[0]!).work as [AppWork];
  assert.deepEqual([live, shipsNext], [null, null]);
  assert.deepEqual(
    branches
      .map(({ ahead, branch, subject, worktree: at }) => [branch, ahead, at, subject])
      .toSorted(),
    [
      ["ahead", true, null, "Ahead"],
      ["new", false, worktree, "One"],
    ],
  );
});

test("status reports the work of the selected crews' apps, and is incomplete without a source", async (t) => {
  const { checkout, git, shas } = repository(t, "One");
  git("tag", "v1");
  const { run, state } = workspace(t, (root) => [
    crew("ada", { cwd: join(root, "ada") }),
    crew("eve", { cwd: join(root, "eve") }),
  ]);
  const status = command(runStatus, "status");
  const { session, ...listed } = item;
  const app = { checkout, main: shas[0], reason: null };
  state.workList = {
    apps: [
      { app: "ada", ...app },
      { app: "eve", ...app, main: null, reason: "no such folder" },
    ],
    items: [{ ...listed, assignee: { session, running: true } }],
  };
  const ada = await run(status, "ada");
  assert.deepEqual([ada.code, ada.report.complete, ada.report.problems], [0, true, []]);
  assert.deepEqual(ada.report.work[0].items, [item]);
  const every = await run(status);
  assert.deepEqual([every.code, every.report.complete], [1, false]);
  assert.deepEqual(every.report.problems, [
    { code: "work-unavailable", message: "work unreadable: no such folder", subject: "eve" },
  ]);
  state.workList = { apps: [{ app: "ada" }] };
  const malformed = await run(status);
  assert.deepEqual([malformed.code, codes(malformed.report)], [1, ["work-unavailable"]]);
});

test("a work list that Coordination Kit could not complete is read, and says that the store was not", () => {
  const list = (store: string) =>
    readWorkList(
      {
        ck: () => ({
          status: 1,
          stdout: JSON.stringify({ apps: [], items: [], store: { status: store } }),
        }),
      },
      "/w",
    ).storeRead;
  assert.deepEqual([list("available"), list("unavailable")], [true, false]);
});

test("the text shows the work of each app", () => {
  const live = { commit: "c".repeat(40), tag: "v1", at: "2026-12-25T10:00:00Z" };
  const branch = { branch: "ada-0002", worktree: null, at: "2026-12-25T11:00:00Z" };
  const none = { nextDelivery: null, branches: [], items: [], shipsNext: null };
  let text = "";
  printReport({ output: (line) => (text += line) }, { format: "text" }, "answer", {
    schema: 5,
    work: [
      {
        app: "ada",
        live,
        shipsNext: Array.from({ length: 12 }, (_, index) => `Change ${index}`),
        nextDelivery: "2026-12-26T00:00:00Z",
        branches: [
          { ...branch, subject: "Draw less", ahead: true },
          { ...branch, branch: "ada-0003", subject: "Old", ahead: false },
        ],
        items: [item],
      },
      { ...none, app: "eve", live: null },
      { ...none, app: "zoe" },
    ],
    problems: [],
    warnings: [],
  });
  assert.deepEqual(text.split("\n"), [
    "Work:",
    "  ada: live v1, 2026-12-25T10:00:00Z",
    "    Ships next: 12 commits",
    ...Array.from({ length: 10 }, (_, index) => `      Change ${index}`),
    "      and 2 more",
    "    Next delivery: 2026-12-26T00:00:00Z",
    "    Branch ada-0002: 2026-12-25T11:00:00Z, Draw less",
    "    Branch ada-0003: no commit yet",
    "    Item ada-0002 (in-progress, blocked, ada-tech): Faster map",
    "  eve: nothing deployed or tagged",
    "  zoe: what is live is unknown",
    "No problems",
  ]);
});

test("status --instructions reads nothing, and the text of status only names it", async (t) => {
  const printed: string[] = [];
  const text = (ports: Ports, ...args: string[]) =>
    runStatus(
      { ...ports, output: (line) => printed.push(line) },
      parseCommand(["status", ...args]),
    );
  const nothing = { ck: () => assert.fail("it reads nothing") };
  assert.equal(await text(nothing, "--instructions"), 0);
  assert.equal(await text(nothing, "--instructions", "--format", "json"), 0);
  assert.match(printed[0]!, /one table: Work, State, Next step/);
  assert.deepEqual(JSON.parse(printed[1]!), { schema: 1, instructions: printed[0] });
  assert.throws(
    () => parseCommand(["status", "ada", "--instructions"]),
    /--instructions cannot be combined with ADDRESS/,
  );
  const { ports, root, run } = workspace(t, (dir) => [crew("ada", { cwd: join(dir, "ada") })]);
  await text(ports, "--root", root);
  assert.equal(
    printed.at(-1),
    "For agents: to report this to the user, run " +
      `npm --prefix '${root}' exec -- workspace-kit status --instructions --root '${root}'`,
  );
  assert.ok(!("instructions" in (await run(command(runStatus, "status"))).report));
});
