import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runningClient } from "../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../adapters/shared/wakeFile.ts";
import { main } from "../cli.ts";
import { classify } from "../commands/args.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { GitError, type GitRunner } from "../core/git.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../core/testFixtures.ts";
import { readRegistry, updateRegistry } from "../registry/store.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { Store, storePath } from "../store/db.ts";
import { cancelQuestion, openQuestion } from "../store/decisions/questions.ts";
import { takeAll } from "../store/messages/testMessages.ts";
import { isCurrentWorkAction } from "../store/messages/workActions.ts";
import { OPERATOR_ACTOR } from "../store/sessions/identity.ts";
import { fakeCodex, withStore } from "../store/testStore.ts";
import { ReasonedStoreError } from "../store/types.ts";
import { refusalLine } from "../testCli.ts";
import {
  workBlock,
  workClose,
  workDrop,
  workHistoryOf,
  workShow,
  workTake,
  workUnblock,
} from "./live.ts";
import { listProjects } from "./projects.ts";
import {
  ADDRESSES,
  commit,
  configureKit,
  GAME,
  git,
  IDS,
  itemOf,
  KIT,
  kitFixture,
  live,
  liveFixture,
  liveIo,
  nameDefaultBranch,
  refusal,
  workFile,
} from "./testLive.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
/** No forge on the remote: no CI to wait for. */
const NO_CI = () => Promise.resolve(undefined);

describe("work verbs on work-file items", () => {
  it("names a worktree command that a shell runs for any path of the checkout", async () => {
    const fixture = kitFixture();
    const folder = "the kit; $(exit 1) 'x'";
    const checkout = join(fixture.base, folder);
    renameSync(fixture.kit, checkout);
    const config = join(fixture.root, "coordination-kit.json");
    const parsed = JSON.parse(readFileSync(config, "utf8"));
    parsed.projects[KIT].path = `../${folder}`;
    writeFileSync(config, JSON.stringify(parsed));
    const kit = live(fixture, IDS.kit);
    const { next } = await workTake(kit, itemOf(kit, KIT, "sk-0001"));
    execFileSync("sh", ["-c", next!], { cwd: fixture.base, stdio: "ignore" });
    expect(existsSync(join(checkout, ".worktrees/sk-0001"))).toBe(true);
  });

  it("wakes a Codex role through its own recorded conversation", async () => {
    const fixture = liveFixture(
      {
        game: { "sg-0001": workFile("sg-0001", "Parent", "approved", { role: "tech" }) },
        kit: { "sk-0001": workFile("sk-0001", "Child", "approved") },
      },
      (sessions) => {
        sessions.find(({ address }) => address === ADDRESSES.tech)!.harness = "codex";
      },
    );
    const native = fakeCodex(IDS.tech);
    const kit = {
      ...live(fixture, IDS.kit, fixture.kit),
      ports: { connect: async () => native.client },
    };
    const item = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, item, { parent: `${GAME}:sg-0001` });
    const result = await workBlock(kit, item, {
      owner: ADDRESSES.tech,
      reason: "Needs the parent",
    });
    expect(result.notice).toMatchObject({ recipient: ADDRESSES.tech });
    expect(native.adds()).toHaveLength(1);
  });

  it("wakes only the role that can act on new work", async () => {
    const fixture = liveFixture({
      game: { "sg-0001": workFile("sg-0001", "Parent", "approved", { role: "tech" }) },
      kit: { "sk-0001": workFile("sk-0001", "Child", "approved") },
    });
    const kit = live(fixture, IDS.kit, fixture.kit);
    const layout = loadLayout(fixture.root);
    await runningClient(layout, "sample-tech");
    const wakePath = wakeFilePath(layout, "sample-tech");
    const item = itemOf(kit, KIT, "sk-0001");
    const recipient = { conversation: IDS.tech, address: ADDRESSES.tech };
    const blocked = { owner: ADDRESSES.tech, reason: "Private blocker details" };
    const work = { kind: "work", ref: `${KIT}:sk-0001` };
    const collect = () => {
      return withStore(layout, (store) => takeAll(store, recipient, "sample-tech").messages);
    };
    const wakeCount = () =>
      existsSync(wakePath)
        ? JSON.parse(readFileSync(wakePath, "utf8")).seq - TEST_CLOCK().getTime()
        : 0;

    await workTake(kit, item, { parent: `${GAME}:sg-0001` });
    await workBlock(kit, item, { reason: "Local check" });
    expect(wakeCount()).toBe(0);
    const result = await workBlock(kit, item, blocked);
    expect(result.notice).toMatchObject({ recipient: ADDRESSES.tech });
    const beforeRetry = Store.forLayout(TEST_CONTEXT, layout);
    const head = beforeRetry.head();
    beforeRetry.close();
    const repeated = await workBlock(kit, item, blocked);
    expect(repeated.duplicate).toBe(true);
    expect(repeated.notice).toBeUndefined();
    const afterRetry = Store.forLayout(TEST_CONTEXT, layout);
    expect(afterRetry.head()).toEqual(head);
    afterRetry.close();
    expect(wakeCount()).toBe(1);
    expect(collect()).toMatchObject([
      {
        body: `Help clear the blocker on ${KIT}:sk-0001.`,
        id: result.notice?.id,
        links: expect.arrayContaining([work]),
      },
    ]);
    workUnblock(kit, item);
    const asker = Store.forLayout(TEST_CONTEXT, layout);
    const session = { ...recipient, session: "sample-tech" };
    const { question } = openQuestion(asker, session, { text: "Hold for this answer" });
    asker.close();
    const later = await workBlock(kit, item, { ...blocked, reason: "New cause" });
    expect(later.notice?.recipient).toBe(ADDRESSES.tech);
    expect(wakeCount()).toBe(1);
    workUnblock(kit, item);
    const clear = Store.forLayout(TEST_CONTEXT, layout);
    cancelQuestion(clear, recipient, question.id, "No decision needed");
    clear.close();
    expect(collect().some(({ id }) => id === later.notice?.id)).toBe(true);
  });

  it("lets a one-off session work on its own item alone", async () => {
    const [task, first] = [
      "00000000-0000-4000-8000-0000000000fa",
      "00000000-0000-4000-8000-0000000000fb",
    ];
    const fixture = kitFixture();
    registerSessions(loadLayout(fixture.root), [
      { address: `${KIT}/task-1`, conversation: task },
      { address: `${KIT}/sk-0001`, conversation: first },
    ]);
    for (const [conversation, item] of [
      [task, "sk-0001"],
      [first, "sk-0002"],
    ] as const) {
      const own = live(fixture, conversation, fixture.kit);
      // eslint-disable-next-line no-await-in-loop
      await expect(workTake(own, itemOf(own, KIT, item))).rejects.toMatchObject({
        code: "owner-mismatch",
        reason: expect.stringContaining("one-off session"),
      });
    }
    const own = live(fixture, first, fixture.kit);
    const item = itemOf(own, KIT, "sk-0001");
    expect((await workTake(own, item)).assignee?.session).toBe(`${KIT}-sk-0001`);
    await workBlock(own, item, { reason: "Waits" });
    expect(workUnblock(own, item).next).toBe(`work close ${KIT}:sk-0001`);
    // It may give the item to the session of its role.
    const given = await workTake(own, item, { harness: "claude" });
    expect(given.notice).toMatchObject({ recipient: KIT, session: KIT });
    expect(await refusal(async () => workDrop(own, item))).toBe("work-taken");
  });

  it("attributes each write to its caller: the owner's session or the operator", async () => {
    const fixture = kitFixture();
    const operator = live(fixture);
    const sk = itemOf(operator, KIT, "sk-0001");
    expect(await refusal(() => workTake(live(fixture, IDS.tech), sk))).toBe("owner-mismatch");
    // The operator, the root and the owner role choose a session of it; another role does not.
    const fromTech = () => workTake(live(fixture, IDS.tech), sk, { harness: "claude" });
    expect(await refusal(fromTech)).toBe("caller-unauthorized");
    expect(await refusal(() => workTake(operator, sk, { harness: "vibe" }))).toBe(
      "session-missing",
    );
    expect(await workTake(operator, sk)).toMatchObject({
      project: KIT,
      duplicate: false,
      owner: KIT,
      record: { owner: KIT, repository: KIT, state: "started" },
    });
    expect((await workTake(live(fixture, IDS.kit), sk)).duplicate).toBe(true);
    // In a game with several roles, the work file names its owner.
    const sg = (id: string) => itemOf(operator, GAME, id);
    expect(await refusal(() => workTake(live(fixture, IDS.art), sg("sg-0001")))).toBe(
      "owner-mismatch",
    );
    expect((await workTake(live(fixture, IDS.tech), sg("sg-0001"))).owner).toBe(ADDRESSES.tech);
    expect(await refusal(() => workTake(live(fixture, IDS.tech), sg("sg-0002")))).toBe(
      "owner-mismatch",
    );
    expect((await workTake(live(fixture, IDS.art), sg("sg-0002"))).owner).toBe(ADDRESSES.art);
    expect((await workTake(live(fixture, IDS.art), sg("sg-0003"))).owner).toBe(ADDRESSES.art);
    withStore(loadLayout(fixture.root), (store) => {
      expect(store.events({ kinds: ["work.started"] }).map(({ actor }) => actor)).toEqual([
        OPERATOR_ACTOR,
        { conversation: IDS.tech, address: ADDRESSES.tech },
        { conversation: IDS.art, address: ADDRESSES.art },
        { conversation: IDS.art, address: ADDRESSES.art },
      ]);
    });
  });

  it("assigns an item to one session at a time and keeps who had it", async () => {
    const fixture = kitFixture((sessions) => {
      sessions.push(
        { conversation: IDS.kit.replace(/a1$/u, "c1"), address: KIT, harness: "pi" },
        { conversation: IDS.kit.replace(/a1$/u, "c2"), address: KIT, harness: "codex" },
      );
    });
    const layout = loadLayout(fixture.root);
    const kit = live(fixture, IDS.kit, fixture.kit);
    const other = live(fixture, undefined, fixture.kit);
    other.env.PI_SESSION_ID = IDS.kit.replace(/a1$/u, "c1");
    const operator = live(fixture);
    const sk = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, sk);
    await runningClient(layout, KIT);
    expect(await refusal(() => workTake(other, sk))).toBe("work-taken");
    expect(await refusal(async () => workDrop(other, sk))).toBe("work-taken");
    await expect(workTake(other, sk)).rejects.toMatchObject({
      reason:
        `${KIT} (claude) has the item and runs; it can run work drop ${KIT}:sk-0001, ` +
        "or take the item from it with --reassign",
    });
    const reassigned = await workTake(other, sk, { reassign: true });
    // The taker runs the take, so it shows running without a probe.
    expect(reassigned).toMatchObject({
      assignee: { running: true, session: `${KIT}-pi` },
      previous: [{ conversation: IDS.kit, harness: "claude", session: KIT }],
    });
    expect(reassigned.record).not.toHaveProperty("assignee");
    expect(reassigned).not.toHaveProperty("notice");
    // The holder gives the item to another session of its role, which gets one message about it.
    const given = await workTake(other, sk, { harness: "claude" });
    expect(given.notice).toMatchObject({ recipient: KIT, session: KIT });
    const notice = () => {
      const store = Store.forLayout(TEST_CONTEXT, layout);
      try {
        const row = store.index.get("messages", [given.notice!.id])!;
        return { body: row.body, current: isCurrentWorkAction(store, row), session: row.session };
      } finally {
        store.close();
      }
    };
    expect(notice()).toEqual({
      body: `You now have work ${KIT}:sk-0001.`,
      current: true,
      session: KIT,
    });
    await workTake(other, sk, { reassign: true });
    expect(notice().current).toBe(false);
    expect(await workDrop(other, sk)).toMatchObject({ duplicate: false, next: null });
    expect((await workShow(kit, sk)).previous.map(({ session }) => session)).toEqual([
      KIT,
      `${KIT}-pi`,
      KIT,
      `${KIT}-pi`,
    ]);
    // A Codex assignee whose running cannot be told keeps the item until it is reassigned.
    expect(await refusal(() => workTake(operator, sk))).toBe("harness-required");
    await workTake(operator, sk, { harness: "codex" });
    expect(await refusal(() => workTake(kit, sk))).toBe("work-assignee-unknown");
    const listing = liveIo(fixture, fixture.kit);
    expect(await main(listing, ["--format=json", "work", "list"])).toBe(EXIT_OK);
    expect(
      (
        JSON.parse(listing.output().out) as { items: { id: string; assignee: unknown }[] }
      ).items.find(({ id }) => id === "sk-0001")?.assignee,
    ).toEqual({ running: null, session: `${KIT}-codex` });
    // The branch named after the item and its worktree.
    const path = join(fixture.base, "sk-0001-worktree");
    git(fixture.kit, "worktree", "add", "-q", "-b", "sk-0001", path);
    expect(await workTake(kit, sk, { reassign: true })).toMatchObject({
      branch: "sk-0001",
      next: `work close ${KIT}:sk-0001`,
      worktree: { dirty: false, path },
    });
    writeFileSync(join(path, "change.txt"), "uncommitted\n");
    expect((await workShow(kit, sk)).worktree).toEqual({ dirty: true, path });
    // A worktree Git still lists whose folder was deleted counts as none.
    rmSync(path, { recursive: true });
    expect(await workShow(kit, sk)).toMatchObject({ branch: "sk-0001", worktree: null });
    const retaken = await workTake(kit, sk, { reassign: true });
    const checkout = realpathSync(fixture.kit);
    expect(retaken).toMatchObject({
      branch: "sk-0001",
      // Git refuses the add while it lists the missing worktree.
      next:
        `git -C ${checkout} worktree prune && ` +
        `git -C ${checkout} worktree add .worktrees/sk-0001 sk-0001`,
      worktree: null,
    });
    execFileSync("sh", ["-c", retaken.next!], { stdio: "ignore" });
    expect(await workTake(kit, sk, { reassign: true })).toMatchObject({
      next: `work close ${KIT}:sk-0001`,
      worktree: { dirty: false, path: join(checkout, ".worktrees/sk-0001") },
    });
  });

  it("rejects an invalid explicit owner instead of inferring the sole role", async () => {
    const fixture = liveFixture({
      kit: {
        "sk-0001": workFile("sk-0001", "Missing", "approved", { role: "" }),
        "sk-0002": workFile("sk-0002", "List", "approved", { role: `[${KIT}]` }),
        "sk-0003": workFile("sk-0003", "Other", "approved", { role: "tech" }),
        "sk-0004": workFile("sk-0004", "Address", "approved", { role: KIT }),
      },
    });
    const operator = live(fixture);
    const refusals = ["sk-0001", "sk-0002", "sk-0003", "sk-0004"].map((id) =>
      refusal(() => workTake(operator, itemOf(operator, KIT, id))),
    );
    expect(await Promise.all(refusals)).toEqual(Array(4).fill("owner-unresolved"));
  });

  it("resolves role as the name of a role of the item's project", async () => {
    const fixture = liveFixture({
      game: {
        "sg-0001": workFile("sg-0001", "Address", "approved", { role: ADDRESSES.art }),
        "sg-0002": workFile("sg-0002", "Name", "approved", { role: "art" }),
        "sg-0003": workFile("sg-0003", "No role", "approved"),
      },
    });
    const operator = live(fixture);
    const sg = (id: string) => itemOf(operator, GAME, id);
    const refusals = [
      refusal(() => workShow(operator, sg("sg-0001"))),
      refusal(() => workTake(operator, sg("sg-0001"))),
    ];
    expect(await Promise.all(refusals)).toEqual(Array(2).fill("owner-unresolved"));
    expect((await workShow(operator, sg("sg-0002"))).owner).toBe(ADDRESSES.art);
    // Without a role an item belongs to the project's default role.
    expect((await workShow(operator, sg("sg-0003"))).owner).toBe(ADDRESSES.tech);
  });

  it("starts a proposed or approved item on local main, not the working tree", async () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    const sk = (id: string) => itemOf(kit, KIT, id);
    expect(await refusal(() => workTake(kit, sk("sk-0003")))).toBe("work-not-open");
    expect(await refusal(() => workTake(kit, sk("sk-0009")))).toBe("work-file-missing");
    // A status change only on a branch does not count.
    commit(fixture.kit, "Branch point", {});
    git(fixture.kit, "checkout", "-q", "-b", "feature");
    commit(fixture.kit, "Reopen on a branch", {
      "docs/work/sk-0003.md": workFile("sk-0003", "Done item", "proposed"),
    });
    expect(await refusal(() => workTake(kit, sk("sk-0003")))).toBe("work-not-open");
    git(fixture.kit, "checkout", "-q", "main");
    git(fixture.kit, "merge", "-q", "--ff-only", "feature");
    expect((await workTake(kit, sk("sk-0003"))).record.state).toBe("started");
    expect((await workTake(kit, sk("sk-0002"))).record.state).toBe("started");
  });

  it("blocks and unblocks", async () => {
    const fixture = kitFixture();
    const kit = live(fixture, undefined, fixture.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, item);
    // A bare PROJECT as the owner is the project's default role.
    await expect(workBlock(kit, item, { reason: "x".repeat(1001) })).rejects.toThrow(
      "reason-invalid",
    );
    const blocked = await workBlock(kit, item, { owner: GAME, reason: "Needs a pin" });
    expect(blocked.record).toMatchObject({
      block: { owner: ADDRESSES.tech, reason: "Needs a pin" },
      state: "blocked",
    });
    expect(
      (await workBlock(kit, item, { owner: ADDRESSES.tech, reason: "Needs a pin" })).duplicate,
    ).toBe(true);
    expect(await refusal(() => workBlock(kit, item, { owner: "nobody", reason: "x" }))).toBe(
      "owner-unknown",
    );
    expect(workUnblock(kit, item).record).toMatchObject({ block: null, state: "started" });
    expect(workUnblock(kit, item).duplicate).toBe(true);
    expect(await refusal(() => workBlock(live(fixture, IDS.tech), item, { reason: "x" }))).toBe(
      "owner-mismatch",
    );
    expect((await workHistoryOf(kit, item)).events.map((event) => event.kind)).toEqual([
      "work.started",
      "work.taken",
      "work.blocked",
      "work.unblocked",
    ]);
  });

  it("shows the present conversation of the session that has an open item", async () => {
    const fixture = kitFixture();
    const layout = loadLayout(fixture.root);
    const change = (mutate: Parameters<typeof updateRegistry>[3]) =>
      updateRegistry(TEST_CLOCK, layout, readRegistry(layout).revision, mutate);
    const operator = live(fixture);
    const item = itemOf(operator, KIT, "sk-0001");
    const shown = async () => (await workShow(operator, item)).assignee?.conversation;
    await workTake(live(fixture, IDS.kit), item);

    const later = IDS.kit.replace(/a1$/u, "b1");
    change((draft) => {
      draft.sessions.find(({ name }) => name === KIT)!.conversation = later;
    });
    expect(await shown()).toBe(later);
    expect(await workTake(live(fixture, later), item)).toMatchObject({
      assignee: { conversation: later, running: true, session: KIT },
      duplicate: true,
    });
    expect((await workHistoryOf(operator, item)).events.at(-1)).toMatchObject({
      kind: "work.taken",
      payload: { conversation: IDS.kit },
    });

    // The recorded one stays once the item is finished.
    commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
    });
    await workClose(operator, item, NO_CI);
    expect(await shown()).toBe(IDS.kit);
  });

  it("closes a done item on its released commit once its CI passes", async () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    const verify = () => workClose(kit, item, NO_CI);
    await workTake(kit, item);
    expect(await refusal(verify)).toBe("work-not-done");

    const sha = commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
    });
    // CI runs that have not passed leave the item open and report their state.
    const pending = {
      runs: [{ name: "build", state: "pending" as const }],
      sha,
      state: "pending" as const,
    };
    expect(
      await workClose(kit, item, (released) => Promise.resolve({ ...pending, sha: released })),
    ).toEqual({
      project: KIT,
      ci: pending,
      commit: sha,
      id: item.id,
      next: `work close ${KIT}:sk-0001`,
      owner: expect.any(String),
      schema: 2,
      workFile: { branch: "main", path: expect.stringContaining("sk-0001.md"), status: "done" },
    });
    expect((await workHistoryOf(kit, item)).events.map(({ kind }) => kind)).toEqual([
      "work.started",
      "work.taken",
    ]);
    const finished = await verify();
    expect(finished.duplicate).toBe(false);
    expect(finished.record).toMatchObject({
      commit: sha,
      finishedStatus: "done",
      state: "finished",
    });
    expect((await verify()).duplicate).toBe(true);

    const io = liveIo(fixture, fixture.root);
    const exit = await main(io, [
      "--format=json",
      "work",
      "list",
      "--state",
      "closed",
      "--since",
      "2000-01-01",
    ]);
    expect(exit, io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out).items).toContainEqual(
      expect.objectContaining({ project: KIT, commit: sha, id: item.id, milestone: "done" }),
    );
    expect(await refusal(() => workBlock(kit, item, { reason: "Late" }))).toBe("work-finished");
    // A done file closes without a start.
    const done = await workClose(kit, itemOf(kit, KIT, "sk-0003"), NO_CI);
    expect(done.record).toMatchObject({ startedAt: null, state: "finished" });
  });

  it("closes only a released commit on the remote's default branch", async () => {
    const fixture = kitFixture();
    git(fixture.kit, "branch", "-m", "main", "trunk");
    nameDefaultBranch(fixture.kit, "trunk");
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0003");
    expect(item.project.branch).toBe("trunk");
    const sha = commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
    });
    expect((await workClose(kit, item, NO_CI)).record).toMatchObject({ state: "finished" });
    const unpushed = itemOf(kit, KIT, "sk-0001");
    expect(await refusal(() => workClose(kit, unpushed, NO_CI))).toBe("work-not-pushed");
    git(fixture.kit, "update-ref", "refs/remotes/origin/trunk", sha);
    expect((await workClose(kit, unpushed, NO_CI)).record).toMatchObject({ commit: sha });
  });

  it("refuses a work file that is not valid, naming the cause", async () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    const reasonOf = async (action: () => Promise<unknown>) => {
      try {
        await action();
        return null;
      } catch (error) {
        return error instanceof ReasonedStoreError
          ? `${error.code}: ${error.reason}`
          : String(error);
      }
    };
    const path = "docs/work/sk-0001.md";
    const approved = readFileSync(join(fixture.kit, path), "utf8");
    commit(fixture.kit, "No front matter", { [path]: "Just prose\n" });
    expect(await reasonOf(() => workTake(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: no front matter`,
    );
    commit(fixture.kit, "Bad front matter", { [path]: "---\nid: sk-0001\nnot a field\n---\n" });
    expect(await reasonOf(() => workTake(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: line 3: expected "key: value"`,
    );
    commit(fixture.kit, "Quoted status", {
      [path]: approved.replace("status: approved", 'status: "approved"'),
    });
    expect(await reasonOf(() => workTake(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: line 4: status must not be quoted: write status: approved`,
    );
    commit(fixture.kit, "Another ID", { [path]: approved.replace("id: sk-0001", "id: sk-0009") });
    expect(await reasonOf(() => workTake(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: id is sk-0009, not sk-0001`,
    );
    commit(fixture.kit, "A directory", { [path]: null, [`${path}/inner.md`]: approved });
    expect(await reasonOf(() => workTake(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: not a regular file`,
    );
    rmSync(join(fixture.kit, path), { recursive: true });
    commit(fixture.kit, "Restore", { [path]: approved });
    expect((await workTake(kit, item)).record.state).toBe("started");
    expect(await refusal(() => workTake(kit, itemOf(kit, KIT, "sk-0099")))).toBe(
      "work-file-missing",
    );
    // A Git failure reading the file is not a missing file.
    const failing: GitRunner = (cwd, args) => {
      if (args[0] === "cat-file") {
        throw new Error("git-failed: fatal: unable to read https://user:token@example.invalid");
      }
      return kit.git(cwd, args);
    };
    expect(await reasonOf(() => workShow({ ...kit, git: failing }, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: git-failed: fatal: unable to read https://example.invalid`,
    );
  });

  it.each([
    {
      expected: { finishedStatus: "superseded", successors: ["sk-0012", "sk-0013"] },
      files: {
        "sk-0012": workFile("sk-0012", "First", "done", { supersedes: ["sk-0009", "sk-0011"] }),
        "sk-0013": workFile("sk-0013", "Second", "approved", { supersedes: ["sk-0011"] }),
        // Names the ID only in its body, and supersedes a longer ID that shares the prefix.
        "sk-0014": workFile("sk-0014", "Mentions sk-0011", "approved", { supersedes: "sk-00111" }),
      },
      name: "superseded by a list",
      payload: { status: "superseded", successors: ["sk-0012", "sk-0013"] },
      status: "superseded",
    },
    {
      expected: { finishedStatus: "cancelled", successors: [] },
      files: {},
      name: "cancelled",
      payload: { status: "cancelled" },
      status: "cancelled",
    },
    {
      expected: { finishedStatus: "done", successors: [] },
      files: {},
      name: "done",
      payload: { sha: expect.stringMatching(/^[0-9a-f]{40}$/) },
      status: "done",
    },
  ])(
    "closes a started item whose work file is $name",
    async ({ expected, files, payload, status }) => {
      const fixture = liveFixture({
        kit: { "sk-0011": workFile("sk-0011", "Replaced item", "approved"), ...files },
      });
      const kit = live(fixture, undefined, fixture.kit);
      const item = itemOf(kit, KIT, "sk-0011");
      await workTake(kit, item);
      commit(fixture.kit, "Close sk-0011", {
        "docs/work/sk-0011.md": workFile("sk-0011", "Replaced item", status),
      });
      const close = () => workClose(kit, item, NO_CI);
      const closed = await close();
      expect(closed.workFile.status).toBe(status);
      expect(closed.record).toMatchObject({ state: "finished", ...expected });
      expect((await close()).duplicate).toBe(true);
      const event = (await workHistoryOf(kit, item)).events.at(-1)!;
      expect(event.kind).toBe("work.finished");
      // A done close records no status, only its released commit.
      expect(event.payload).toEqual({ id: "sk-0011", owner: KIT, repository: KIT, ...payload });
      expect((await workShow(kit, item)).record).toMatchObject(expected);
    },
  );

  it("refuses a superseded item that no work file on main supersedes", async () => {
    const fixture = liveFixture({
      kit: {
        "sk-0011": workFile("sk-0011", "Replaced item", "superseded"),
        "sk-0012": workFile("sk-0012", "Related", "approved", { related: ["sk-0011"] }),
      },
    });
    const kit = live(fixture, IDS.kit);
    const item = itemOf(kit, KIT, "sk-0011");
    // A successor only in the working tree does not count: `work close` reads the default branch.
    writeFileSync(
      join(fixture.kit, "docs/work/sk-0013.md"),
      workFile("sk-0013", "Uncommitted", "approved", { supersedes: "sk-0011" }),
    );
    expect(await refusal(() => workClose(kit, item, NO_CI))).toBe("successor-missing");
    expect((await workShow(kit, item)).record).toBeNull();
  });

  it("names the command that removes a closed item's worktree and branch", async () => {
    const fixture = liveFixture({
      kit: { "sk-0011": workFile("sk-0011", "Stopped item", "cancelled") },
    });
    const kit = live(fixture, IDS.kit);
    const next = async () => (await workClose(kit, itemOf(kit, KIT, "sk-0011"), NO_CI)).next;
    const checkout = realpathSync(fixture.kit);
    const path = join(checkout, ".worktrees/sk-0011");
    const branchOnly = `git -C ${checkout} branch -d sk-0011`;
    git(fixture.kit, "worktree", "add", "-q", "-b", "sk-0011", path);
    expect(await next()).toBe(`git -C ${checkout} worktree remove ${path} && ${branchOnly}`);
    rmSync(path, { recursive: true });
    expect(await next()).toBe(`git -C ${checkout} worktree prune && ${branchOnly}`);
    git(fixture.kit, "worktree", "prune");
    expect(await next()).toBe(branchOnly);
    git(fixture.kit, "checkout", "-q", "sk-0011");
    expect(await next()).toBeNull();
    git(fixture.kit, "checkout", "-q", "main");
    git(fixture.kit, "branch", "-d", "sk-0011");
    expect(await next()).toBeNull();
  });

  it("links a cross-role child to its parent as a parent edge", async () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    const tech = live(fixture, IDS.tech);
    const child = await workTake(kit, itemOf(kit, KIT, "sk-0001"), { parent: `${GAME}:sg-0001` });
    expect(child.record.parent).toEqual({ id: "sg-0001", repository: GAME });
    expect(child.owner).toBe(KIT);
    expect(
      await refusal(() =>
        workTake(kit, itemOf(kit, KIT, "sk-0001"), { parent: `${GAME}:sg-0002` }),
      ),
    ).toBe("parent-conflict");
    const sg = itemOf(tech, GAME, "sg-0001");
    expect(await refusal(() => workTake(tech, sg, { parent: `${KIT}:sk-0009` }))).toBe(
      "parent-missing",
    );
    expect(await refusal(() => workTake(tech, sg, { parent: "elsewhere:sk-0001" }))).toBe(
      "project-unknown",
    );
    // A bare parent resolves in the project holding the working directory: the root project here.
    expect(await refusal(() => workTake(tech, sg, { parent: "sk-0001" }))).toBe("parent-missing");
    const fromGame = live(fixture, IDS.kit, fixture.game);
    expect(
      (await workTake(fromGame, itemOf(kit, KIT, "sk-0001"), { parent: "sg-0001" })).duplicate,
    ).toBe(true);
    expect((await workShow(tech, sg)).record).toBeNull();
    await workTake(tech, sg);
    expect((await workShow(tech, sg)).record?.children).toEqual([
      { id: "sk-0001", repository: KIT },
    ]);
    // The close tells the parent's owner, once.
    commit(fixture.kit, "Finish the child", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
    });
    const close = () => workClose(kit, itemOf(kit, KIT, "sk-0001"), NO_CI);
    const { notice } = (await close()) as { notice?: { id: string } };
    expect(notice).toMatchObject({ recipient: ADDRESSES.tech });
    withStore(loadLayout(fixture.root), (store) => {
      expect(store.index.get("messages", [notice!.id])!.body).toBe(
        `Work ${KIT}:sk-0001, a part of your item, is closed as done.`,
      );
    });
    expect(await close()).not.toHaveProperty("notice");
  });
});

describe("the plan of an item", () => {
  const PLAN = "Replace the parser.";
  const APPROVED = "approved (user, 2026-12-31)";
  const ITEM = `${KIT}:sk-0001`;
  const QUESTION = `question open --work ${ITEM} --text 'Approve the plan of ${ITEM}?'`;
  const planned = (status: string, plan: string, planText = "<!-- Describe it. -->") => ({
    "docs/work/sk-0001.md": workFile("sk-0001", "Planned item", status, { plan, planText }),
  });
  const setup = (files: Record<string, string>) => {
    const fixture = kitFixture();
    commit(fixture.kit, "Plan", files);
    const cli = async (format: string, ...argv: string[]) => {
      const io = liveIo(fixture, fixture.kit, IDS.kit);
      const exit = await main(io, [`--format=${format}`, ...argv]);
      expect(exit, io.output().err).toBe(EXIT_OK);
      return io.output().out;
    };
    return {
      fixture,
      json: async (...argv: string[]) => JSON.parse(await cli("json", ...argv)),
      text: (...argv: string[]) => cli("text", ...argv),
    };
  };

  it.each([
    ["missing", "required", undefined, "needs a plan", "Plan: missing; "],
    ["written", "required", PLAN, "plan waits for the user's approval", "Plan: waits for the user"],
    ["approved", APPROVED, PLAN, undefined, "Plan: approved\n"],
  ])("shows a %s plan", async (state, plan, planText, fact, line) => {
    const { fixture, json, text } = setup(planned("approved", plan, planText));
    const taken = await json("work", "take", "sk-0001");
    const waits = state !== "approved";
    expect(taken).toMatchObject({
      next: waits ? QUESTION : expect.stringContaining("worktree add"),
      plan: state,
    });
    const steps = await text("work", "take", "sk-0001");
    expect(steps.includes("It needs an approved plan before you build it:\n1. ")).toBe(waits);
    expect(
      steps.includes("`## Plan` of docs/work/sk-0001.md, after Scope. Commit only that file"),
    ).toBe(state === "missing");
    expect(steps.includes(`\`${QUESTION}\`. Ask the user and wait`)).toBe(waits);
    expect(steps.includes("\nNext: ")).toBe(!waits);
    // A worktree changes nothing about it.
    git(fixture.kit, "worktree", "add", "-q", "-b", "sk-0001", join(fixture.base, "tree"));
    expect((await json("work", "take", "sk-0001")).next).toBe(
      waits ? QUESTION : `work close ${ITEM}`,
    );
    await json("work", "block", "sk-0001", "--reason", "Waits");
    expect((await json("work", "unblock", "sk-0001")).next).toBe(
      `work ${waits ? "take" : "close"} ${ITEM}`,
    );
    expect(await json("work", "show", "sk-0001")).toMatchObject({ plan: state });
    expect(await text("work", "show", "sk-0001")).toContain(line);
    const { items } = await json("work", "list", KIT);
    expect(items.map((item: { id: string; plan: unknown }) => [item.id, item.plan])).toEqual([
      ["sk-0001", state],
      ["sk-0002", null],
    ]);
    const listed = await text("work", "list", KIT);
    expect(listed).toContain(`- ${ITEM} in-progress${waits ? `, ${fact}` : ""}, ${KIT} (claude)`);
    expect(listed).toContain(`- ${KIT}:sk-0002 proposed: `);
  });

  it("is needed on the default branch before a done item closes", async () => {
    const { fixture } = setup(planned("done", "required"));
    const kit = live(fixture, IDS.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    const close = () => workClose(kit, item, NO_CI);
    await expect(close()).rejects.toMatchObject({
      code: "work-plan-unapproved",
      reason:
        `write the plan, ask the user with question open --work ${ITEM} --text TEXT, then set ` +
        "plan: approved (user, YYYY-MM-DD) in docs/work/sk-0001.md on branch main",
    });
    commit(fixture.kit, "Write", planned("done", "required", PLAN));
    await expect(close()).rejects.toMatchObject({
      reason: expect.stringMatching(/^ask the user with /u),
    });
    commit(
      fixture.kit,
      "Approve it itself",
      planned("done", `approved (${KIT}, 2026-12-31)`, PLAN),
    );
    expect(await refusal(close)).toBe("work-plan-unapproved");
    commit(fixture.kit, "Approve nothing", planned("done", APPROVED));
    expect(await refusal(close)).toBe("work-plan-unapproved");
    commit(fixture.kit, "Approve", planned("done", APPROVED, PLAN));
    expect(
      await refusal(() =>
        workClose(kit, item, async () => {
          commit(fixture.kit, "Ask again", planned("done", "required", PLAN));
        }),
      ),
    ).toBe("work-local-changed");
    commit(fixture.kit, "Approve again", planned("done", APPROVED, PLAN));
    expect((await close()).record).toMatchObject({ finishedStatus: "done" });
  });

  it("is needed by every item of a project that requires it, also without the field", async () => {
    const files = (text: string) => ({ "docs/work/sk-0001.md": text });
    const plain = (status: string, options = {}) =>
      files(workFile("sk-0001", "Planned item", status, options));
    const { fixture, json } = setup(plain("approved"));
    configureKit(fixture.root, { plan: { required: true } });
    const state = async () => {
      const { next, plan } = await json("work", "take", "sk-0001");
      return [plan, next === QUESTION];
    };
    expect(await state()).toEqual(["missing", true]);
    commit(fixture.kit, "Write", plain("approved", { planText: PLAN }));
    expect(await state()).toEqual(["written", true]);
    const { items } = await json("work", "list", KIT);
    expect(items.map(({ plan }: { plan: unknown }) => plan)).toEqual(["written", "missing"]);
    commit(fixture.kit, "Finish", plain("done", { planText: PLAN }));
    const kit = live(fixture, IDS.kit);
    const close = () => workClose(kit, itemOf(kit, KIT, "sk-0001"), NO_CI);
    expect(await refusal(close)).toBe("work-plan-unapproved");
    commit(fixture.kit, "Approve", plain("done", { plan: APPROVED, planText: PLAN }));
    expect((await close()).record).toMatchObject({ finishedStatus: "done" });
  });

  it("is not needed to cancel an item", async () => {
    const { fixture } = setup(planned("cancelled", "required"));
    const kit = live(fixture, IDS.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    expect((await workShow(kit, item)).plan).toBeNull();
    expect((await workClose(kit, item, NO_CI)).record).toMatchObject({
      finishedStatus: "cancelled",
    });
  });

  it("is free text without the field", async () => {
    const { fixture, json } = setup({
      "docs/work/sk-0001.md": workFile("sk-0001", "Free", "done", { planText: PLAN }),
    });
    expect(await json("work", "show", "sk-0001")).toMatchObject({ plan: null });
    const kit = live(fixture, IDS.kit);
    const closed = await workClose(kit, itemOf(kit, KIT, "sk-0001"), NO_CI);
    expect(closed.record).toMatchObject({ finishedStatus: "done" });
  });
});

describe("work commands", () => {
  it("runs take, block, show, history and list through the CLI with JSON output", async () => {
    const fixture = kitFixture();
    commit(fixture.kit, "Close an item the coordinator approved", {
      "docs/work/sk-0004.md": workFile("sk-0004", "Coordinator item", "done", {
        approved: "game-coordinator, 2026-11-01",
      }),
    });
    const run = async (conversation: string | undefined, ...argv: string[]) => {
      const io = liveIo(fixture, fixture.kit, conversation);
      const exit = await main(io, ["--format=json", ...argv]);
      return { exit, ...io.output() };
    };
    const list = async (...argv: string[]) => {
      const result = await run(undefined, "work", "list", ...argv);
      expect(result.exit, result.err).toBe(EXIT_OK);
      return JSON.parse(result.out);
    };
    const ids = (entries: readonly { id: string }[]) => entries.map(({ id }) => id);
    const started = await run(IDS.kit, "work", "take", "sk-0001");
    expect(started.exit, started.err).toBe(EXIT_OK);
    // The calling session runs the take, so it is shown running without a probe.
    expect(JSON.parse(started.out)).toMatchObject({
      project: KIT,
      assignee: { conversation: IDS.kit, harness: "claude", running: true, session: KIT },
      branch: null,
      next: `git -C ${realpathSync(fixture.kit)} worktree add -b sk-0001 .worktrees/sk-0001 main`,
      previous: [],
      record: { state: "started" },
      schema: 2,
      worktree: null,
    });
    const refused = await run(IDS.tech, "work", "block", "sk-0001", "--reason", "Waits");
    expect(refused).toMatchObject({ err: refusalLine("owner-mismatch"), exit: EXIT_REFUSED });
    for (const argv of [
      ["work", "block", "sk-0001"],
      ["work", "take"],
      ["work", "commit", "sk-0001", SHA],
      ["work", "graph"],
      ["work", "list", "--state", "done"],
      ["work", "list", "--since", "2026-11-01"],
      ["work", "list", "--all"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(IDS.kit, ...argv)).exit, argv.join(" ")).toBe(EXIT_USAGE);
    }
    const show = await run(undefined, "work", "show", `${KIT}:sk-0001`);
    expect(JSON.parse(show.out)).toMatchObject({
      owner: KIT,
      record: { commit: null, state: "started" },
      workFile: { status: "approved", title: "Approved item" },
    });
    const history = await run(undefined, "work", "history", "sk-0001");
    expect(
      (JSON.parse(history.out) as { events: { kind: string }[] }).events.map((e) => e.kind),
    ).toEqual(["work.started", "work.taken"]);

    // Open items carry the store's milestone; a query matches IDs and titles.
    const open = await list();
    expect(open.complete).toBe(true);
    expect(
      open.items.map(({ id, project }: { project: string; id: string }) => `${project}:${id}`),
    ).toEqual([
      `${GAME}:sg-0001`,
      `${GAME}:sg-0002`,
      `${GAME}:sg-0003`,
      `${KIT}:sk-0001`,
      `${KIT}:sk-0002`,
    ]);
    expect(open.items.find(({ id }: { id: string }) => id === "sk-0001")).toEqual({
      project: KIT,
      assignee: { running: false, session: KIT },
      blocked: false,
      closedAt: null,
      commit: null,
      id: "sk-0001",
      milestone: "in-progress",
      owner: KIT,
      plan: null,
      pr: null,
      review: null,
      started: true,
      startedBy: null,
      title: "Approved item",
    });
    expect(open.items.find(({ id }: { id: string }) => id === "sg-0003")).toMatchObject({
      owner: ADDRESSES.art,
    });
    expect((await list("--match", "sk-0003")).items).toMatchObject([
      { milestone: "done", owner: KIT },
    ]);
    const found = await list(GAME, "--match", "Owned item");
    expect(found).toMatchObject({ match: "title", query: "Owned item", status: "match" });
    expect(ids(found.items)).toEqual(["sg-0003"]);
    expect((await list("--match", "nothing here")).status).toBe("no-match");

    // `--state` narrows a match, and a project may be named more than once.
    expect(await list("--match", "sk-0003", "--state", "open")).toMatchObject({ items: [] });
    expect(ids((await list(KIT, GAME, KIT)).items)).toHaveLength(5);
    const nobody = await run(undefined, "work", "list", "nobody");
    expect(nobody.err).toContain('"error":"project-unknown"');

    // Closed items: those `work close` closed carry its time, newest first; file-only ones last.
    const verified = await run(IDS.kit, "work", "close", "sk-0004");
    expect(verified.exit, verified.err).toBe(EXIT_OK);
    expect(ids((await list("--state", "closed")).items)).toEqual(["sk-0004", "sk-0003"]);
    const since = await list("--state", "closed", "--since", "2026-11-01");
    expect(since).toMatchObject({ since: "2026-11-01T00:00:00.000Z" });
    expect(since.items).toMatchObject([
      { closedAt: expect.any(String), id: "sk-0004", milestone: "done" },
    ]);
    expect((await list("--state", "closed", "--since", "2100-01-01")).items).toEqual([]);

    // A bare ID names the project at the working directory; outside every project, none.
    const root = liveIo(fixture, fixture.root);
    expect(await main(root, ["--format=json", "work", "show", "sk-0001"])).toBe(EXIT_REFUSED);
    expect(root.output().err).toBe(
      '{"error":"work-file-missing","reason":"project game-coordinator has no item sk-0001; ' +
        'for that of project sample-kit give sample-kit:sk-0001"}\n',
    );
    const sent = await run(undefined, "msg", "send", "--to", `${GAME}:sk-0001`, "--body", "Hi.");
    expect(sent.err).toContain(
      `"work-not-open","reason":"project ${GAME} has no item sk-0001; for that of project ${KIT} give`,
    );
    // A closed item of another project is no recipient either.
    const late = await run(undefined, "msg", "send", "--to", `${GAME}:sk-0003`, "--body", "Hi.");
    expect(late.err).toContain("work-not-open");
    expect(late.err).not.toContain(KIT);
    const outside = liveIo(fixture, fixture.base);
    expect(await main(outside, ["--format=json", "work", "show", "sk-0001"])).toBe(EXIT_REFUSED);
    expect(outside.output().err).toBe(refusalLine("work-project-required"));

    // A Git failure inside the project's repository is transient.
    const context = live(fixture);
    const kit = realpathSync(fixture.kit);
    const broken: GitRunner = (cwd, args) => {
      if (cwd.startsWith(kit)) {
        throw new Error("git-failed: fatal: index file corrupt");
      }
      return context.git(cwd, args);
    };
    const layout = loadLayout(fixture.root);
    const failing = { ...context, projects: listProjects(broken, layout), git: broken };
    let failure: unknown;
    try {
      await workShow(failing, itemOf(failing, KIT, "sk-0001"));
    } catch (error) {
      failure = error;
    }
    expect(classify(failure)).toEqual({
      exit: EXIT_INVALID,
      message: "project-git-failed: git-failed: fatal: index file corrupt",
    });
    // A store refusal a retry cannot clear ends the partial list with its own code.
    writeFileSync(join(storePath(layout), "journal", "batches", "stray"), "");
    const pointed = await run(undefined, "work", "list");
    expect(pointed).toMatchObject({ exit: EXIT_REFUSED });
    expect(JSON.parse(pointed.err)).toMatchObject({ error: "journal-corrupt" });
    expect(JSON.parse(pointed.out)).toMatchObject({
      complete: false,
      store: { reason: "journal-corrupt", status: "unavailable" },
    });
  });

  it("shows a store record whose work file left the default branch", async () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    await workTake(kit, itemOf(kit, KIT, "sk-0001"));
    commit(fixture.kit, "Remove the started item", { "docs/work/sk-0001.md": null });
    expect(await workShow(kit, itemOf(kit, KIT, "sk-0001"))).toMatchObject({
      owner: KIT,
      record: { id: "sk-0001", state: "started" },
      workFile: null,
    });
    const { events } = await workHistoryOf(kit, itemOf(kit, KIT, "sk-0001"));
    expect(events.map(({ kind }) => kind)).toContain("work.started");
    commit(fixture.kit, "Remove the proposed item", { "docs/work/sk-0002.md": null });
    expect(await refusal(() => workShow(kit, itemOf(kit, KIT, "sk-0002")))).toBe(
      "work-file-missing",
    );
    expect(await refusal(() => workHistoryOf(kit, itemOf(kit, KIT, "sk-0002")))).toBe(
      "work-file-missing",
    );
  });
});

describe("work resolution failures", () => {
  it.each([
    ["is cancelled", ["cancelled"]],
    ["is done anew by another commit", ["approved", "done"]],
  ])("refuses a close whose item %s during the CI wait", async (_what, statuses) => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "First", "done") } });
    const context = live(fixture, IDS.kit);
    const item = itemOf(context, KIT, "sk-0001");
    const closing = workClose(context, item, () => {
      for (const status of statuses) {
        commit(fixture.kit, status, {
          "docs/work/sk-0001.md": workFile("sk-0001", "First", status),
        });
      }
      return Promise.resolve(undefined);
    });
    await expect(closing).rejects.toMatchObject({ code: "work-local-changed" });
    const { record } = await workClose(context, item, NO_CI);
    expect(record.finishedStatus).toBe(statuses.at(-1));
  });

  it("refuses unexpected ancestry failures instead of giving push advice", async () => {
    const fixture = kitFixture();
    commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
    });
    nameDefaultBranch(fixture.kit, "main");
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    for (const failure of [
      new GitError("git-failed: fatal: missing object", 128),
      new Error("object unreadable"),
    ]) {
      const failing: GitRunner = (cwd, args) => {
        if (args[0] === "merge-base") {
          throw failure;
        }
        return kit.git(cwd, args);
      };
      // eslint-disable-next-line no-await-in-loop
      await expect(workClose({ ...kit, git: failing }, item, NO_CI)).rejects.toMatchObject({
        code: "project-git-failed",
        reason: failure.message,
      });
    }
    expect((await workShow(kit, item)).record).toBeNull();
  });

  it("propagates a CI failure without closing the item", async () => {
    const fixture = kitFixture();
    commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
    });
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    const failure = new Error("CI unavailable");
    await expect(workClose(kit, item, () => Promise.reject(failure))).rejects.toBe(failure);
    expect((await workShow(kit, item)).record).toBeNull();
  });

  it("does not turn an invalid summary index into missing-file advice", async () => {
    const fixture = kitFixture();
    commit(fixture.kit, "Invalid summary index", {
      "docs/summaries/README.md": "---\ncovers: not-an-id\n---\n",
    });
    const kit = live(fixture);
    expect(await refusal(() => workShow(kit, itemOf(kit, KIT, "sk-0099")))).toBe(
      "summary-index-invalid",
    );

    const io = liveIo(fixture, fixture.kit);
    expect(
      await main(io, [
        "--format=json",
        "work",
        "new",
        "sk-0099",
        "--title",
        "Again",
        "--scope",
        "Check.",
      ]),
    ).toBe(EXIT_REFUSED);
    expect(JSON.parse(io.output().err)).toMatchObject({ error: "summary-index-invalid" });
    expect(existsSync(join(fixture.kit, "docs/work/sk-0099.md"))).toBe(false);
  });

  it("does not turn an unavailable parent checkout into parent-missing", async () => {
    const fixture = liveFixture({
      game: {
        "sg-0001": workFile("sg-0001", "Parent", "approved", { role: "tech" }),
      },
      kit: { "sk-0002": workFile("sk-0002", "Child", "proposed") },
    });
    const kit = live(fixture, IDS.kit);
    const projects = kit.projects.map((project) =>
      project.id === GAME
        ? {
            ...project,
            checkout: null,
            gitFailed: true,
            reason: "git-failed: fatal: bad remote",
          }
        : project,
    );
    const context = { ...kit, projects };
    await expect(
      workTake(context, itemOf(context, KIT, "sk-0002"), { parent: `${GAME}:sg-0001` }),
    ).rejects.toMatchObject({
      code: "project-git-failed",
      reason: "git-failed: fatal: bad remote",
    });

    const confirmed = kit.projects.map((project) =>
      project.id === GAME
        ? { ...project, checkout: null, reason: "project-path-missing" }
        : project,
    );
    await expect(
      workTake({ ...kit, projects: confirmed }, itemOf(kit, KIT, "sk-0002"), {
        parent: `${GAME}:sg-0001`,
      }),
    ).rejects.toMatchObject({ code: "parent-missing" });
  });
});
