import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { runningServer } from "../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../adapters/claude/wakeFile.ts";
import { main } from "../cli.ts";
import { classify } from "../commands/args.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import type { GitRunner } from "../core/git.ts";
import { TEST_CONTEXT, TEST_HOST } from "../core/testFixtures.ts";
import { registerSessions, type SessionInput } from "../registry/testRegistry.ts";
import { Store, storePath } from "../store/db.ts";
import {
  cancelQuestion,
  openQuestion,
  recordQuestionAnswer,
  releaseHold,
  setHold,
} from "../store/decisions/questions.ts";
import { takeAll } from "../store/messages/testInbox.ts";
import { OPERATOR_ACTOR } from "../store/sessions/identity.ts";
import { fakeCodex } from "../store/testStore.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { listApps } from "./apps.ts";
import {
  wakeWorkNotice,
  workBlock,
  workClose,
  workDrop,
  workHistoryOf,
  workReady,
  workShow,
  workTake,
  workUnblock,
} from "./live.ts";
import {
  commit,
  CREWS,
  GAME,
  git,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  liveIo,
  workFile,
} from "./testLive.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const ALPHA = "00000000-0000-4000-8000-0000000000b1";
/** No forge on the remote: no CI to wait for. */
const NO_CI = () => Promise.resolve(undefined);

function code(action: () => unknown): string | null {
  try {
    action();
    return null;
  } catch (error) {
    return error instanceof StoreError ? error.code : String(error);
  }
}

async function refusal(action: () => Promise<unknown>): Promise<string | null> {
  try {
    await action();
    return null;
  } catch (error) {
    return error instanceof StoreError ? error.code : String(error);
  }
}

/** A review stage with one Codex reviewer whose criteria are `SKILL.md`. */
const REVIEW_POLICY = {
  "SKILL.md": "Trusted criteria",
  "coordination-kit.json": JSON.stringify({
    review: [
      {
        type: "ai",
        blockOnFail: true,
        runByDefault: true,
        reviewers: [{ model: { codex: "test-model" }, name: "reviewer", skill: "SKILL.md" }],
        maxRounds: 1,
      },
    ],
  }),
};

/**
 * An Io in `cwd` whose `codex` passes the review when its prompt holds the trusted criteria and
 * `scope`, the item's work file text.
 */
function reviewerIo(fixture: ReturnType<typeof liveFixture>, cwd: string, scope: string) {
  const bin = join(fixture.base, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "codex"),
    [
      "#!/usr/bin/env node",
      'import("node:fs").then((fs) => {',
      "const args = process.argv.slice(2);",
      'const prompt = fs.readFileSync(0, "utf8");',
      `for (const text of ["Trusted criteria", ${JSON.stringify(scope)}]) if (!prompt.includes(text)) process.exit(1);`,
      'fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ findings: [] }));',
      "});",
    ].join("\n"),
    { mode: 0o700 },
  );
  const io = liveIo(fixture, cwd);
  return { ...io, env: { ...io.env, PATH: `${bin}:${io.env.PATH}` } };
}

/**
 * A linked worktree of `repo` on the new branch `candidate`. The primary checkout stays on its
 * default branch.
 */
function candidateWorktree(fixture: ReturnType<typeof liveFixture>, repo: string): string {
  const path = join(fixture.base, `${basename(repo)}-candidate`);
  git(repo, "worktree", "add", "-q", "-b", "candidate", path);
  return path;
}

/** Give `repo` one remote whose HEAD ref names `branch` as the default branch. */
function nameDefaultBranch(repo: string, branch: string): void {
  git(repo, "remote", "add", "origin", join(repo, "unused-remote"));
  git(repo, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
}

/** The kit's lead runs on Codex, so a review from a plain shell runs the Codex reviewer. */
function codexKit(sessions: SessionInput[]): void {
  sessions.find(({ crew }) => crew === CREWS.kit)!.harness = "codex";
}

function kitFixture(change?: (sessions: SessionInput[]) => void) {
  return liveFixture(
    {
      game: {
        "sg-0001": workFile("sg-0001", "Tech item", "approved", { owner: CREWS.tech }),
        "sg-0002": workFile("sg-0002", "Art item", "approved", { owner: CREWS.art }),
        "sg-0003": workFile("sg-0003", "Owned item", "approved", { owner: CREWS.art }),
      },
      kit: {
        "sk-0001": workFile("sk-0001", "Approved item", "approved"),
        "sk-0002": workFile("sk-0002", "Proposed item", "proposed"),
        "sk-0003": workFile("sk-0003", "Done item", "done"),
      },
    },
    change,
  );
}

describe("work verbs on work-file items", () => {
  it("wakes a Codex crew through its own recorded conversation", async () => {
    const fixture = liveFixture(
      {
        game: { "sg-0001": workFile("sg-0001", "Parent", "approved", { owner: CREWS.tech }) },
        kit: { "sk-0001": workFile("sk-0001", "Child", "approved") },
      },
      (sessions) => {
        sessions.find(({ crew }) => crew === CREWS.tech)!.harness = "codex";
      },
    );
    const native = fakeCodex(IDS.tech);
    const kit = {
      ...live(fixture, IDS.kit, fixture.kit),
      wakePorts: { connect: async () => native.client },
    };
    const item = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, item, { parent: `${GAME}:sg-0001` });
    const result = await wakeWorkNotice(
      kit,
      workBlock(kit, item, { owner: CREWS.tech, reason: "Needs the parent" }),
    );
    expect(result.notice).toMatchObject({ recipient: CREWS.tech });
    expect(native.adds()).toHaveLength(1);
  });

  it("wakes only the crew that can act on new work", async () => {
    const fixture = liveFixture({
      game: { "sg-0001": workFile("sg-0001", "Parent", "approved", { owner: CREWS.tech }) },
      kit: { "sk-0001": workFile("sk-0001", "Child", "approved") },
    });
    const kit = live(fixture, IDS.kit, fixture.kit);
    const layout = loadLayout(fixture.root);
    await runningServer(layout, "sample-tech");
    const wakePath = wakeFilePath(layout, "sample-tech");
    const item = itemOf(kit, KIT, "sk-0001");
    const recipient = { conversation: IDS.tech, crew: CREWS.tech };
    const blocked = { owner: CREWS.tech, reason: "Private blocker details" };
    const work = { kind: "work", ref: `${KIT}:sk-0001` };
    const collect = () => {
      const store = Store.forLayout(TEST_CONTEXT, layout);
      try {
        return takeAll(store, recipient, "sample-tech").messages;
      } finally {
        store.close();
      }
    };
    const wakeCount = () =>
      existsSync(wakePath) ? JSON.parse(readFileSync(wakePath, "utf8")).seq : 0;

    await workTake(kit, item, { parent: `${GAME}:sg-0001` });
    await wakeWorkNotice(kit, workBlock(kit, item, { reason: "Local check" }));
    expect(wakeCount()).toBe(0);
    const result = await wakeWorkNotice(kit, workBlock(kit, item, blocked));
    expect(result.notice).toMatchObject({ recipient: CREWS.tech });
    const beforeRetry = Store.forLayout(TEST_CONTEXT, layout);
    const head = beforeRetry.head();
    beforeRetry.close();
    const repeated = await wakeWorkNotice(kit, workBlock(kit, item, blocked));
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
    const ready = await wakeWorkNotice(kit, workReady(kit, item));
    expect(ready.notice).toMatchObject({ recipient: CREWS.tech });
    expect((await wakeWorkNotice(kit, workReady(kit, item))).duplicate).toBe(true);
    expect(wakeCount()).toBe(2);
    expect(collect()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          body: `Review ready work ${KIT}:sk-0001.`,
          id: ready.notice?.id,
          links: expect.arrayContaining([work]),
        }),
      ]),
    );
    const asker = Store.forLayout(TEST_CONTEXT, layout);
    const session = { ...recipient, session: "sample-tech" };
    const { question } = openQuestion(asker, session, { title: "Hold for this answer" });
    asker.close();
    const later = await wakeWorkNotice(
      kit,
      workBlock(kit, item, { ...blocked, reason: "New cause" }),
    );
    expect(later.notice?.recipient).toBe(CREWS.tech);
    expect(wakeCount()).toBe(2);
    workUnblock(kit, item);
    const clear = Store.forLayout(TEST_CONTEXT, layout);
    cancelQuestion(clear, recipient, question.id, "No decision needed");
    clear.close();
    await wakeWorkNotice(kit, later);
    expect(wakeCount()).toBe(2);
    expect(collect().some(({ id }) => id === later.notice?.id)).toBe(true);
  });

  it("attributes each write to its caller: the owner's session or the operator", async () => {
    const fixture = kitFixture();
    const operator = live(fixture);
    const sk = itemOf(operator, KIT, "sk-0001");
    expect(await refusal(() => workTake(live(fixture, IDS.tech), sk))).toBe("not-owner");
    // The operator names the session; only the root names another.
    expect(await refusal(() => workTake(operator, sk))).toBe("session-required");
    const fromKit = (session: string) => workTake(live(fixture, IDS.kit), sk, { session });
    expect(await refusal(() => fromKit(KIT))).toBe("crew-not-authorized");
    const named = (session: string) => workTake(operator, sk, { session });
    expect(await refusal(() => named("nobody"))).toBe("session-unknown");
    expect(await refusal(() => named("sample-tech"))).toBe("not-owner");
    expect(await named(KIT)).toMatchObject({
      app: KIT,
      duplicate: false,
      owner: KIT,
      record: { owner: KIT, repository: KIT, state: "started" },
    });
    expect((await workTake(live(fixture, IDS.kit), sk)).duplicate).toBe(true);
    // In a game with several crews, the work file names its owner.
    const sg = (id: string) => itemOf(operator, GAME, id);
    expect(await refusal(() => workTake(live(fixture, IDS.art), sg("sg-0001")))).toBe("not-owner");
    expect((await workTake(live(fixture, IDS.tech), sg("sg-0001"))).owner).toBe(CREWS.tech);
    expect(await refusal(() => workTake(live(fixture, IDS.tech), sg("sg-0002")))).toBe("not-owner");
    expect((await workTake(live(fixture, IDS.art), sg("sg-0002"))).owner).toBe(CREWS.art);
    expect((await workTake(live(fixture, IDS.art), sg("sg-0003"))).owner).toBe(CREWS.art);
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    try {
      expect(store.events({ kinds: ["work.started"] }).map(({ actor }) => actor)).toEqual([
        OPERATOR_ACTOR,
        { conversation: IDS.tech, crew: CREWS.tech },
        { conversation: IDS.art, crew: CREWS.art },
        { conversation: IDS.art, crew: CREWS.art },
      ]);
    } finally {
      store.close();
    }
  });

  it("assigns an item to one session at a time and keeps who had it", async () => {
    const fixture = kitFixture((sessions) => {
      sessions.push(
        { conversation: IDS.kit.replace(/a1$/u, "c1"), crew: KIT },
        { conversation: IDS.kit.replace(/a1$/u, "c2"), crew: KIT, harness: "codex" },
      );
    });
    const layout = loadLayout(fixture.root);
    const kit = live(fixture, IDS.kit, fixture.kit);
    const other = live(fixture, IDS.kit.replace(/a1$/u, "c1"), fixture.kit);
    const operator = live(fixture);
    const sk = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, sk);
    await runningServer(layout, KIT);
    expect(await refusal(() => workTake(other, sk))).toBe("work-taken");
    expect(await refusal(async () => workDrop(other, sk))).toBe("work-taken");
    const reassigned = await workTake(other, sk, { reassign: true });
    expect(reassigned).toMatchObject({
      assignee: { running: false, session: `${KIT}-2` },
      previous: [{ conversation: IDS.kit, harness: "claude", session: KIT }],
    });
    expect(reassigned.record).not.toHaveProperty("assignee");
    expect(workDrop(other, sk)).toMatchObject({ duplicate: false, next: null });
    expect((await workShow(kit, sk)).previous.map(({ session }) => session)).toEqual([
      KIT,
      `${KIT}-2`,
    ]);
    // A Codex assignee whose running cannot be told keeps the item until it is reassigned.
    await workTake(operator, sk, { session: `${KIT}-3` });
    expect(await refusal(() => workTake(kit, sk))).toBe("work-assignee-unknown");
    const listing = liveIo(fixture, fixture.kit);
    expect(await main(listing, ["work", "list"])).toBe(EXIT_OK);
    expect(
      (
        JSON.parse(listing.output().out) as { items: { id: string; assignee: unknown }[] }
      ).items.find(({ id }) => id === "sk-0001")?.assignee,
    ).toEqual({ running: null, session: `${KIT}-3` });
    // The branch named after the item and its worktree.
    const path = join(fixture.base, "sk-0001-worktree");
    git(fixture.kit, "worktree", "add", "-q", "-b", "sk-0001", path);
    expect(await workTake(kit, sk, { reassign: true })).toMatchObject({
      branch: "sk-0001",
      next: `work review ${KIT}:sk-0001`,
      worktree: { dirty: false, path },
    });
    writeFileSync(join(path, "change.txt"), "uncommitted\n");
    expect((await workShow(kit, sk)).worktree).toEqual({ dirty: true, path });
  });

  it("rejects an invalid explicit owner instead of inferring the sole crew", async () => {
    const fixture = liveFixture({
      kit: {
        "sk-0001": workFile("sk-0001", "Missing", "approved", { owner: "" }),
        "sk-0002": workFile("sk-0002", "List", "approved", { owner: `[${KIT}]` }),
        "sk-0003": workFile("sk-0003", "Other", "approved", { owner: CREWS.tech }),
      },
    });
    const operator = live(fixture);
    const refusals = ["sk-0001", "sk-0002", "sk-0003"].map((id) =>
      refusal(() => workTake(operator, itemOf(operator, KIT, id))),
    );
    expect(await Promise.all(refusals)).toEqual(Array(3).fill("owner-unresolved"));
  });

  it("resolves owner as an address of the item's app", async () => {
    const fixture = liveFixture({
      game: {
        "sg-0001": workFile("sg-0001", "Bare crew name", "approved", { owner: "art" }),
        "sg-0002": workFile("sg-0002", "Full address", "approved", { owner: CREWS.art }),
        "sg-0003": workFile("sg-0003", "No default", "approved", { owner: GAME }),
        "sg-0004": workFile("sg-0004", "No owner", "approved"),
      },
      kit: { "sk-0001": workFile("sk-0001", "App address", "approved", { owner: KIT }) },
    });
    const operator = live(fixture);
    const sg = (id: string) => itemOf(operator, GAME, id);
    const refusals = ["sg-0001", "sg-0003", "sg-0004"].flatMap((id) => [
      refusal(() => workShow(operator, sg(id))),
      refusal(() => workTake(operator, sg(id))),
    ]);
    expect(await Promise.all(refusals)).toEqual(Array(6).fill("owner-unresolved"));
    expect((await workShow(operator, sg("sg-0002"))).owner).toBe(CREWS.art);
    expect(
      (await workTake(operator, itemOf(operator, KIT, "sk-0001"), { session: KIT })).owner,
    ).toBe(KIT);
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

  it("reads the store's hold records: work, crew and app scopes", async () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const tech = live(fixture, IDS.tech);
    const sk = itemOf(kit, KIT, "sk-0001");
    const sg = itemOf(kit, GAME, "sg-0001");
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    const coordinator = { conversation: IDS.coordinator, crew: CREWS.coordinator };
    const kitActor = { conversation: IDS.kit, crew: KIT };
    const holdIds = async () => (await workShow(kit, sk)).holds.map((hold) => hold.id);
    setHold(store, coordinator, { id: "h-work", reason: "Waiting", scope: `work:${KIT}:sk-0001` });
    setHold(store, kitActor, { id: "h-crew", reason: "Paused", scope: "crew" });
    setHold(store, coordinator, { id: "h-app", reason: "Cutover", scope: `app:${GAME}` });
    setHold(store, coordinator, { id: "h-other", reason: "Other", scope: `work:${KIT}:sk-0002` });
    expect(await holdIds()).toEqual(["h-work", "h-crew"]);
    expect(await refusal(() => workTake(kit, sk, { session: KIT }))).toBe("work-held");
    expect(await refusal(() => workTake(tech, sg))).toBe("work-held");
    releaseHold(store, coordinator, "h-app");
    expect((await workTake(tech, sg)).record.state).toBe("started");
    releaseHold(store, coordinator, "h-work");
    releaseHold(store, kitActor, "h-crew");
    expect((await workTake(kit, sk, { session: KIT })).record.state).toBe("started");
    store.close();
  });

  it("fences only exact Codex question dependencies and releases them on the explicit answer", async () => {
    const fixture = kitFixture();
    const tech = live(fixture, IDS.tech);
    const art = live(fixture, IDS.art);
    const host = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    const actor = { conversation: IDS.art, crew: CREWS.art };
    const blocked = itemOf(tech, GAME, "sg-0001");
    openQuestion(host, actor, {
      codex: { thread: IDS.art },
      dependsOn: [{ id: blocked.id, repository: GAME }],
      id: "q-required",
      title: "Which technical option?",
    });
    expect((await workShow(tech, blocked)).pendingQuestions).toEqual(["q-required"]);
    expect(await refusal(() => workTake(tech, blocked))).toBe("work-question-pending");
    expect((await workTake(art, itemOf(art, GAME, "sg-0002"))).record.state).toBe("started");
    recordQuestionAnswer(TEST_HOST, host, actor, "q-required", {
      text: "Use the first option.",
      work: "sg-0002",
    });
    expect((await workTake(tech, blocked)).record.state).toBe("started");
    host.close();
  });

  it("exits 0 for an AI review the configuration turns off", async () => {
    const fixture = kitFixture();
    const io = liveIo(fixture, fixture.kit);
    expect(await main(io, ["work", "review", "sk-0001"]), io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toEqual({
      next: `work ready ${KIT}:sk-0001 --summary TEXT --evidence REF`,
      schema: 1,
      status: "off",
    });
  });

  it("exits 1 after an AI review with blocking findings, with nothing on stderr", async () => {
    const fixture = kitFixture(codexKit);
    commit(fixture.kit, "Enable review on main", {
      "SKILL.md": "Trusted criteria",
      "coordination-kit.json": JSON.stringify({
        review: [
          {
            type: "ai",
            blockOnFail: true,
            runByDefault: true,
            reviewers: [{ model: { codex: "test-model" }, name: "reviewer", skill: "SKILL.md" }],
            maxRounds: 2,
          },
        ],
      }),
    });
    const candidate = candidateWorktree(fixture, fixture.kit);
    commit(candidate, "Candidate", { "change.txt": "candidate diff" });
    const finding = {
      description: "Wrong",
      evidence: "change.txt",
      id: "f1",
      location: "change.txt:1",
      severity: "blocking",
    };
    const bin = join(fixture.root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "codex"),
      [
        "#!/usr/bin/env node",
        'import("node:fs").then((fs) => {',
        "const args = process.argv.slice(2);",
        'fs.readFileSync(0, "utf8");',
        `fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], ${JSON.stringify(
          JSON.stringify({ findings: [finding] }),
        )});`,
        "});",
      ].join("\n"),
      { mode: 0o700 },
    );
    const kit = live(fixture, undefined, candidate);
    await workTake(kit, itemOf(kit, KIT, "sk-0001"), { session: KIT });
    const io = liveIo(fixture, candidate);
    const withProvider = {
      ...io,
      env: { ...io.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${io.env.PATH}` },
    };
    expect(await main(withProvider, ["work", "review", "sk-0001"])).toBe(EXIT_INVALID);
    expect(io.output().err).toBe("");
    expect(JSON.parse(io.output().out)).toMatchObject({ status: "findings" });
    // A provider failure stays transient: exit 1 with its code on stderr.
    commit(candidate, "Fix", { "change.txt": "fixed diff" });
    writeFileSync(join(bin, "codex"), "#!/usr/bin/env node\nprocess.exit(1);\n", { mode: 0o700 });
    const failed = liveIo(fixture, candidate);
    const env = { ...failed.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${failed.env.PATH}` };
    expect(await main({ ...failed, env }, ["work", "review", "sk-0001"])).toBe(EXIT_INVALID);
    expect(failed.output().err).toBe(
      "coordination-kit: ai-review-provider-failure: reviewer: codex-failed: codex exited with status 1\n",
    );
  });

  it("requires an exact AI review of the caller's checkout before ready", async () => {
    const fixture = kitFixture(codexKit);
    commit(fixture.kit, "Enable review on main", {
      "SKILL.md": "Trusted criteria",
      "coordination-kit.json": JSON.stringify({
        review: [
          {
            type: "ai",
            blockOnFail: true,
            runByDefault: true,
            reviewers: [{ model: { codex: "test-model" }, name: "reviewer", skill: "SKILL.md" }],
            maxRounds: 1,
          },
        ],
      }),
    });
    const candidate = candidateWorktree(fixture, fixture.kit);
    const cwd = join(candidate, "docs");
    const kit = live(fixture, undefined, cwd);
    const item = itemOf(kit, KIT, "sk-0001");
    const sha = commit(candidate, "Candidate", { "change.txt": "candidate diff" });
    const bin = join(fixture.root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "codex"),
      [
        "#!/usr/bin/env node",
        'import("node:fs").then((fs) => {',
        "const args = process.argv.slice(2);",
        'const prompt = fs.readFileSync(0, "utf8");',
        'for (const flag of ["read-only", "shell_tool", "test-model"]) if (!args.includes(flag)) process.exit(1);',
        'if (!prompt.includes("Trusted criteria") || !prompt.includes("candidate diff")) process.exit(1);',
        'fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({ findings: [] }));',
        "});",
      ].join("\n"),
      { mode: 0o700 },
    );
    await workTake(kit, item, { session: KIT });
    expect(code(() => workReady(kit, item))).toBe("ai-review-required");
    expect(() => workReady(live(fixture), item)).toThrow(
      expect.objectContaining({
        code: "work-checkout-mismatch",
        reason:
          `expected a worktree of ${realpathSync(fixture.kit)}, such as .worktrees/${item.id} ` +
          `on branch ${item.id}; found ${realpathSync(fixture.root)} on branch main`,
      }),
    );
    const io = liveIo(fixture, cwd);
    // A Codex caller's review runs the Codex provider.
    const withProvider = {
      ...io,
      env: { ...io.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${io.env.PATH}` },
    };
    const exit = await main(withProvider, ["work", "review", item.id]);
    expect(exit, JSON.stringify(io.output())).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect(workReady(kit, item).record.state).toBe("ready");
    commit(candidate, "Different candidate", { "change.txt": "new change" });
    expect(code(() => workReady(kit, item))).toBe("ai-review-required");
  });

  it("blocks, unblocks and readies", async () => {
    const fixture = kitFixture();
    const kit = live(fixture, undefined, fixture.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    expect(code(() => workReady(kit, item))).toBe("work-not-started");
    await workTake(kit, item, { session: KIT });
    const blocked = workBlock(kit, item, { owner: CREWS.coordinator, reason: "Needs a pin" });
    expect(blocked.record).toMatchObject({
      block: { owner: CREWS.coordinator, reason: "Needs a pin" },
      state: "blocked",
    });
    expect(
      workBlock(kit, item, { owner: CREWS.coordinator, reason: "Needs a pin" }).duplicate,
    ).toBe(true);
    expect(code(() => workBlock(kit, item, { owner: "nobody", reason: "x" }))).toBe(
      "owner-unregistered",
    );
    expect(code(() => workReady(kit, item))).toBe("work-blocked");
    expect(workUnblock(kit, item).record).toMatchObject({ block: null, state: "started" });
    expect(workUnblock(kit, item).duplicate).toBe(true);
    expect(code(() => workReady(kit, item, { evidence: ["two words"], summary: "Done" }))).toBe(
      "invalid-ref",
    );
    const input = { evidence: ["ci:run-1", "https://ci.example.test/2"], summary: "Pin added" };
    expect(workReady(kit, item, input).record.state).toBe("ready");
    expect(workReady(kit, item).duplicate).toBe(true);
    // The summary and evidence references stay on the ready event.
    expect(
      workHistoryOf(kit, item).events.find(({ kind }) => kind === "work.ready")?.payload,
    ).toMatchObject(input);
    expect(code(() => workBlock(live(fixture, IDS.tech), item, { reason: "x" }))).toBe("not-owner");
    expect(workHistoryOf(kit, item).events.map((event) => event.kind)).toEqual([
      "work.started",
      "work.taken",
      "work.blocked",
      "work.unblocked",
      "work.ready",
    ]);
  });

  it("closes a done item on its released commit once its CI passes", async () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    const verify = () => workClose(kit, item, NO_CI);
    await workTake(kit, item, { session: KIT });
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
      app: KIT,
      ci: pending,
      id: item.id,
      next: `work close ${KIT}:sk-0001`,
      owner: expect.any(String),
      schema: 1,
      workFile: { path: expect.stringContaining("sk-0001.md"), status: "done" },
    });
    expect(workHistoryOf(kit, item).events.map(({ kind }) => kind)).toEqual([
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
    const exit = await main(io, ["work", "list", "--state", "closed", "--since", "2000-01-01"]);
    expect(exit, io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out).items).toContainEqual(
      expect.objectContaining({ app: KIT, commit: sha, id: item.id, milestone: "done" }),
    );
    expect(code(() => workBlock(kit, item, { reason: "Late" }))).toBe("work-finished");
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
    expect(item.app.branch).toBe("trunk");
    const sha = commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "Approved item", "done"),
    });
    expect((await workClose(kit, item, NO_CI)).record).toMatchObject({ state: "finished" });
    const unpushed = itemOf(kit, KIT, "sk-0001");
    expect(await refusal(() => workClose(kit, unpushed, NO_CI))).toBe("work-not-pushed");
    git(fixture.kit, "update-ref", "refs/remotes/origin/trunk", sha);
    expect((await workClose(kit, unpushed, NO_CI)).record).toMatchObject({ commit: sha });
  });

  it("reviews work files on the default branch the remote's HEAD names", async () => {
    const fixture = kitFixture(codexKit);
    git(fixture.kit, "branch", "-m", "main", "trunk");
    nameDefaultBranch(fixture.kit, "trunk");
    commit(fixture.kit, "Enable review on trunk", REVIEW_POLICY);
    git(fixture.kit, "checkout", "-q", "-b", "candidate");
    const sha = commit(fixture.kit, "Candidate", { "change.txt": "candidate diff" });
    const kit = live(fixture, undefined, fixture.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, item, { session: KIT });
    expect(code(() => workReady(kit, item))).toBe("ai-review-required");
    const io = reviewerIo(fixture, fixture.kit, "Approved item");
    expect(await main(io, ["work", "review", item.id]), io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect(workReady(kit, item).record.state).toBe("ready");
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
    expect(await reasonOf(() => workTake(kit, item, { session: KIT }))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: no front matter`,
    );
    commit(fixture.kit, "Bad front matter", { [path]: "---\nid: sk-0001\nnot a field\n---\n" });
    expect(await reasonOf(() => workTake(kit, item, { session: KIT }))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: line 3: expected "key: value"`,
    );
    commit(fixture.kit, "Another ID", { [path]: approved.replace("id: sk-0001", "id: sk-0009") });
    expect(await reasonOf(() => workTake(kit, item, { session: KIT }))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: id is sk-0009, not sk-0001`,
    );
    commit(fixture.kit, "A directory", { [path]: null, [`${path}/inner.md`]: approved });
    expect(await reasonOf(() => workTake(kit, item, { session: KIT }))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: not a regular file`,
    );
    rmSync(join(fixture.kit, path), { recursive: true });
    commit(fixture.kit, "Restore", { [path]: approved });
    expect((await workTake(kit, item, { session: KIT })).record.state).toBe("started");
    expect(await refusal(() => workTake(kit, itemOf(kit, KIT, "sk-0099"), { session: KIT }))).toBe(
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
    "closes a ready item whose work file is $name",
    async ({ expected, files, payload, status }) => {
      const fixture = liveFixture({
        kit: { "sk-0011": workFile("sk-0011", "Replaced item", "approved"), ...files },
      });
      const kit = live(fixture, undefined, fixture.kit);
      const item = itemOf(kit, KIT, "sk-0011");
      await workTake(kit, item, { session: KIT });
      workReady(kit, item);
      commit(fixture.kit, "Close sk-0011", {
        "docs/work/sk-0011.md": workFile("sk-0011", "Replaced item", status),
      });
      const close = () => workClose(kit, item, NO_CI);
      const closed = await close();
      expect(closed.workFile.status).toBe(status);
      expect(closed.record).toMatchObject({ state: "finished", ...expected });
      expect((await close()).duplicate).toBe(true);
      const event = workHistoryOf(kit, item).events.at(-1)!;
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
    // A successor only in the working tree does not count: verify reads `main`.
    writeFileSync(
      join(fixture.kit, "docs/work/sk-0013.md"),
      workFile("sk-0013", "Uncommitted", "approved", { supersedes: "sk-0011" }),
    );
    expect(await refusal(() => workClose(kit, item, NO_CI))).toBe("successor-missing");
    expect((await workShow(kit, item)).record).toBeNull();
  });

  it("refuses to close a declined item", async () => {
    const fixture = liveFixture({
      kit: { "sk-0011": workFile("sk-0011", "Declined item", "declined") },
    });
    const kit = live(fixture, IDS.kit);
    expect(await refusal(() => workClose(kit, itemOf(kit, KIT, "sk-0011"), NO_CI))).toBe(
      "work-not-done",
    );
  });

  it("links a cross-crew child to its parent as a parent edge", async () => {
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
      "app-unknown",
    );
    expect(await refusal(() => workTake(tech, sg, { parent: "Not A Ref" }))).toBe("invalid-parent");
    // A bare parent resolves in the app holding the working directory: the root app here.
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
  });

  it("rebuilds the work projection from the events", async () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    await workTake(kit, item);
    workBlock(kit, item, { reason: "Waiting" });
    const before = (await workShow(kit, item)).record;
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    store.rebuild();
    store.close();
    expect((await workShow(kit, item)).record).toEqual(before);
  });
});

describe("work commands", () => {
  it("runs start, ready, show, history and list through the CLI with JSON output", async () => {
    const fixture = kitFixture();
    commit(fixture.kit, "Close an item the coordinator approved", {
      "docs/work/sk-0004.md": workFile("sk-0004", "Coordinator item", "done", {
        approved: "game-coordinator, 2026-11-01",
      }),
    });
    const run = async (conversation: string | undefined, ...argv: string[]) => {
      const io = liveIo(fixture, fixture.kit, conversation);
      const exit = await main(io, argv);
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
    expect(JSON.parse(started.out)).toMatchObject({
      app: KIT,
      assignee: { conversation: IDS.kit, harness: "claude", running: false, session: KIT },
      branch: null,
      next: `git -C ${realpathSync(fixture.kit)} worktree add -b sk-0001 .worktrees/sk-0001 main`,
      previous: [],
      record: { state: "started" },
      schema: 1,
      worktree: null,
    });
    const ready = ["--summary", "Validated", "--evidence", "ci:run-1", "--evidence", "ci:run-2"];
    const refused = await run(IDS.tech, "work", "ready", "sk-0001", ...ready);
    expect(refused).toMatchObject({ err: '{"error":"not-owner"}\n', exit: EXIT_REFUSED });
    for (const argv of [
      ["work", "ready", "sk-0001", "--summary", "Validated"],
      ["work", "take"],
      ["work", "commit", "sk-0001", SHA],
      ["work", "graph"],
      ["work", "list", "--state", "done"],
      ["work", "list", "--since", "2026-11-01"],
      ["work", "list", "--state", "open", "--audit"],
      ["work", "list", "Done item", "--state", "closed"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(IDS.kit, ...argv)).exit, argv.join(" ")).toBe(EXIT_USAGE);
    }
    expect((await run(IDS.kit, "work", "ready", "sk-0001", ...ready)).exit).toBe(EXIT_OK);
    const show = await run(undefined, "work", "show", `${KIT}:sk-0001`);
    expect(JSON.parse(show.out)).toMatchObject({
      holds: [],
      owner: KIT,
      record: { commit: null, state: "ready" },
      workFile: { status: "approved", title: "Approved item" },
    });
    const history = await run(undefined, "work", "history", "sk-0001");
    expect(
      (JSON.parse(history.out) as { events: { kind: string }[] }).events.map((e) => e.kind),
    ).toEqual(["work.started", "work.taken", "work.ready"]);

    // Open items carry the store's milestone; a query matches IDs and titles.
    const open = await list();
    expect(open.complete).toBe(true);
    expect(open.items.map(({ app, id }: { app: string; id: string }) => `${app}:${id}`)).toEqual([
      `${GAME}:sg-0001`,
      `${GAME}:sg-0002`,
      `${GAME}:sg-0003`,
      `${KIT}:sk-0001`,
      `${KIT}:sk-0002`,
    ]);
    expect(open.items.find(({ id }: { id: string }) => id === "sk-0001")).toEqual({
      app: KIT,
      assignee: { running: false, session: KIT },
      blocked: false,
      closedAt: null,
      commit: null,
      id: "sk-0001",
      milestone: "ready",
      owner: KIT,
      started: true,
      title: "Approved item",
    });
    expect(open.items.find(({ id }: { id: string }) => id === "sg-0003")).toMatchObject({
      owner: CREWS.art,
    });
    expect((await list("sk-0003")).items).toMatchObject([{ milestone: "done", owner: KIT }]);
    const found = await list("Owned item");
    expect(found).toMatchObject({ match: "title", query: "Owned item", status: "match" });
    expect(ids(found.items)).toEqual(["sg-0003"]);
    expect((await list("nothing here")).status).toBe("no-match");

    // Closed items: those `work close` closed carry its time, newest first; file-only ones last.
    const verified = await run(IDS.kit, "work", "close", "sk-0004");
    expect(verified.exit, verified.err).toBe(EXIT_OK);
    expect(ids((await list("--state", "closed")).items)).toEqual(["sk-0004", "sk-0003"]);
    const since = await list("--state", "closed", "--since", "2026-11-01");
    expect(since).toMatchObject({ audit: false, since: "2026-11-01T00:00:00.000Z" });
    expect(since.items).toMatchObject([
      { closedAt: expect.any(String), id: "sk-0004", milestone: "done" },
    ]);
    expect(ids((await list("--state", "closed", "--audit")).items)).toEqual(["sk-0003"]);
    expect((await list("--state", "closed", "--since", "2100-01-01")).items).toEqual([]);

    // A bare ID names the app at the working directory; outside every app, none.
    const root = liveIo(fixture, fixture.root);
    expect(await main(root, ["work", "show", "sk-0001"])).toBe(EXIT_REFUSED);
    expect(root.output().err).toBe('{"error":"work-file-missing"}\n');
    const outside = liveIo(fixture, fixture.base);
    expect(await main(outside, ["work", "show", "sk-0001"])).toBe(EXIT_REFUSED);
    expect(outside.output().err).toBe('{"error":"work-app-required"}\n');

    // A Git failure inside the app's repository is transient.
    const context = live(fixture);
    const kit = realpathSync(fixture.kit);
    const broken: GitRunner = (cwd, args) => {
      if (cwd.startsWith(kit)) {
        throw new Error("git-failed: fatal: index file corrupt");
      }
      return context.git(cwd, args);
    };
    const layout = loadLayout(fixture.root);
    const failing = { ...context, apps: listApps(broken, layout), git: broken };
    let failure: unknown;
    try {
      await workShow(failing, itemOf(failing, KIT, "sk-0001"));
    } catch (error) {
      failure = error;
    }
    expect(classify(failure)).toEqual({
      exit: EXIT_INVALID,
      message: "app-git-failed: git-failed: fatal: index file corrupt",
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
      holds: [],
      owner: KIT,
      record: { id: "sk-0001", state: "started" },
      workFile: null,
    });
    commit(fixture.kit, "Remove the proposed item", { "docs/work/sk-0002.md": null });
    expect(await refusal(() => workShow(kit, itemOf(kit, KIT, "sk-0002")))).toBe(
      "work-file-missing",
    );
  });
});

describe("apps sharing one checkout", () => {
  function monorepo() {
    const fixture = liveFixture();
    commit(fixture.root, "Add two apps", {
      "apps/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "approved"),
      "apps/beta/docs/work/be-0001.md": workFile("be-0001", "Beta item", "approved"),
      "coordination-kit.json": `${JSON.stringify({
        apps: {
          alpha: { path: "apps/alpha" },
          beta: { path: "apps/beta" },
          "game-coordinator": { path: ".", short: "coord" },
          [GAME]: {
            defaultCrew: "tech",
            name: "Sample",
            short: "sample",
            path: `../${GAME}`,
            crews: ["art", "tech"],
          },
          [KIT]: { path: `../${KIT}`, short: "kit" },
        },
        schema: 3,
      })}\n`,
    });
    return fixture;
  }

  it("selects the app from the working directory and keeps each app's items apart", async () => {
    const fixture = monorepo();
    registerSessions(loadLayout(fixture.root), [
      { conversation: ALPHA, crew: "alpha" },
      { conversation: IDS.coordinator.replace(/a0$/u, "b2"), crew: "beta" },
    ]);
    const alpha = live(fixture, undefined, join(fixture.root, "apps/alpha/docs"));
    expect(alpha.apps.map(({ id, within }) => [id, within])).toEqual([
      ["alpha", "apps/alpha"],
      ["beta", "apps/beta"],
      ["game-coordinator", ""],
      [GAME, ""],
      [KIT, ""],
    ]);
    const io = liveIo(fixture, join(fixture.root, "apps/alpha"));
    const taken = await main(io, ["work", "take", "al-0001", "--session", "alpha"]);
    expect(taken, io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({
      app: "alpha",
      owner: "alpha",
      workFile: { path: "apps/alpha/docs/work/al-0001.md" },
    });
    const beta = liveIo(fixture, join(fixture.root, "apps/beta"));
    expect(await main(beta, ["work", "take", "al-0001"])).toBe(EXIT_REFUSED);
    expect(beta.output().err).toBe('{"error":"work-file-missing"}\n');
    expect((await workTake(alpha, itemOf(alpha, "beta", "be-0001"), { session: "beta" })).app).toBe(
      "beta",
    );
    commit(fixture.root, "Finish al-0001", {
      "apps/alpha/docs/work/al-0001.md": workFile("al-0001", "Alpha item", "done"),
    });
    const closed = await workClose(alpha, itemOf(alpha, "alpha", "al-0001"), NO_CI);
    expect(closed.record).toMatchObject({ repository: "alpha", state: "finished" });
    const listed = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      expect(await main(io, ["work", "list", ...argv]), io.output().err).toBe(EXIT_OK);
      const { items } = JSON.parse(io.output().out) as {
        items: { app: string; id: string; milestone: string }[];
      };
      return items.filter(({ app }) => app !== KIT && app !== GAME);
    };
    expect(await listed()).toEqual([
      expect.objectContaining({ app: "beta", id: "be-0001", milestone: "in-progress" }),
    ]);
    expect(await listed("--state", "closed", "--since", "2026-01-01")).toEqual([
      expect.objectContaining({ app: "alpha", id: "al-0001", milestone: "done" }),
    ]);
  });

  it("reviews an app's work file in its subdirectory", async () => {
    const fixture = monorepo();
    const config = JSON.parse(readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"));
    commit(fixture.root, "Enable review", {
      ...REVIEW_POLICY,
      "coordination-kit.json": `${JSON.stringify({
        ...config,
        review: JSON.parse(REVIEW_POLICY["coordination-kit.json"]).review,
      })}\n`,
    });
    registerSessions(loadLayout(fixture.root), [
      { conversation: ALPHA, crew: "alpha", harness: "codex" },
    ]);
    const candidate = candidateWorktree(fixture, fixture.root);
    const sha = commit(candidate, "Candidate", { "apps/alpha/change.txt": "candidate diff" });
    const cwd = join(candidate, "apps/alpha");
    const alpha = live(fixture, undefined, cwd);
    const item = itemOf(alpha, "alpha", "al-0001");
    await workTake(alpha, item, { session: "alpha" });
    expect(code(() => workReady(alpha, item))).toBe("ai-review-required");
    const io = reviewerIo(fixture, cwd, "Alpha item");
    expect(await main(io, ["work", "review", "al-0001"]), io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect(workReady(alpha, item).record.state).toBe("ready");
  });

  it("writes a question's decision line into its app's work file, not the checkout root's", async () => {
    const fixture = monorepo();
    const layout = loadLayout(fixture.root);
    registerSessions(layout, [{ conversation: ALPHA, crew: "alpha" }]);
    const run = async (cwd: string, ...argv: string[]) => {
      const io = liveIo(fixture, cwd, ALPHA);
      const exit = await main(io, argv);
      return { exit, ...io.output() };
    };
    const inAlpha = join(fixture.root, "apps/alpha");
    const opened = await run(
      inAlpha,
      "question",
      "open",
      "q-alpha",
      "--title",
      "Pick?",
      "--work",
      "al-0001",
    );
    expect(opened.exit, opened.err).toBe(EXIT_OK);
    expect(JSON.parse(opened.out).question).toMatchObject({ crew: "alpha", work: "al-0001" });
    expect(
      await run(
        inAlpha,
        "question",
        "open",
        "q-beta",
        "--title",
        "Pick?",
        "--work",
        "beta:be-0001",
      ),
    ).toMatchObject({ err: '{"error":"work-app-mismatch"}\n', exit: EXIT_REFUSED });
    // A bare ID outside every app, with several apps, names no item.
    expect(
      await run(
        fixture.base,
        "question",
        "open",
        "q-none",
        "--title",
        "Pick?",
        "--work",
        "al-0001",
      ),
    ).toMatchObject({ err: '{"error":"work-app-required"}\n', exit: EXIT_REFUSED });
    const answered = await run(fixture.root, "question", "answer", "q-alpha", "--text", "Yes.");
    expect(answered.exit, answered.err).toBe(EXIT_OK);
    const path = join(fixture.root, "apps/alpha/docs/work/al-0001.md");
    expect(JSON.parse(answered.out).workFile).toMatchObject({
      path,
      status: "applied",
      written: true,
    });
    expect(readFileSync(path, "utf8")).toMatch(
      /^- D1 \(user, \d{4}-\d{2}-\d{2}; answers q-alpha\): Yes\.$/m,
    );
    expect(existsSync(join(fixture.root, "docs/work/al-0001.md"))).toBe(false);
  });
});

describe("work-file owners after a rename", () => {
  it("resolves a committed owner through the journal's renames", async () => {
    const fixture = liveFixture({
      game: { "sg-0003": workFile("sg-0003", "Owned item", "approved", { owner: CREWS.art }) },
    });
    const painter = `${GAME}/painter`;
    const run = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      const exit = await main(io, argv);
      return { exit, ...io.output() };
    };
    const renamed = await run("crew", "rename", CREWS.art, painter);
    expect(renamed.exit, renamed.err).toBe(EXIT_OK);
    // The rewritten work file is not committed and the configuration records no former name.
    git(fixture.game, "checkout", "--", ".");
    const config = JSON.parse(readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"));
    expect(config).not.toHaveProperty("renamed");
    expect(readFileSync(join(fixture.game, "docs/work/sg-0003.md"), "utf8")).toContain(
      `crew: ${CREWS.art}\n`,
    );

    const listed = await run("work", "list");
    expect(listed.exit, listed.err).toBe(EXIT_OK);
    expect(JSON.parse(listed.out).items).toMatchObject([{ id: "sg-0003", owner: painter }]);
    const shown = await run("work", "show", `${GAME}:sg-0003`);
    expect(shown.exit, shown.err).toBe(EXIT_OK);
    expect(JSON.parse(shown.out)).toMatchObject({ owner: painter });
    const checked = await run("check", GAME);
    expect(checked.out).not.toContain("owner must name");
  });
});
