import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

import { describe, expect, it } from "vitest";

import { wakeFilePath } from "../adapters/claude/wakeFile.ts";
import { main } from "../cli.ts";
import { classify } from "../commands/args.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import type { GitRunner } from "../core/git.ts";
import { TEST_CLOCK, TEST_CONTEXT, TEST_HOST } from "../core/testFixtures.ts";
import { updateRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import {
  cancelQuestion,
  openQuestion,
  recordQuestionAnswer,
  releaseHold,
  setHold,
} from "../store/decisions/questions.ts";
import { readInbox } from "../store/messages/messages.ts";
import { OPERATOR_ACTOR } from "../store/sessions/identity.ts";
import {
  appendClosedRequest,
  appendImportedRequest,
  fakeCodex,
  type ImportedRequest,
} from "../store/testStore.ts";
import { ReasonedStoreError, StoreError } from "../store/types.ts";
import { listApps } from "./apps.ts";
import {
  wakeWorkNotice,
  workBlock,
  workCancel,
  workCommit,
  workHistoryOf,
  workReady,
  workShow,
  workStart,
  workUnblock,
  workVerify,
} from "./live.ts";
import {
  commit,
  GAME,
  git,
  IDS,
  itemOf,
  KIT,
  live,
  liveFixture,
  liveIo,
  ROLES,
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

/** The kit's role runs on Codex, so a review from a plain shell runs the Codex reviewer. */
function codexKit(roles: Record<string, Record<string, unknown>>): void {
  roles[ROLES.kit]!.harness = "codex";
}

function kitFixture(change?: (roles: Record<string, Record<string, unknown>>) => void) {
  return liveFixture(
    {
      game: {
        "sg-0001": workFile("sg-0001", "Tech item", "approved"),
        "sg-0002": workFile("sg-0002", "Art item", "approved", { design: "art" }),
        "sg-0003": workFile("sg-0003", "Owned item", "approved", { owner: ROLES.art }),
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
  it.each(["claude", "codex"] as const)(
    "wakes only the %s role that can act on new work",
    async (harness) => {
      const fixture = liveFixture(
        {
          game: { "sg-0001": workFile("sg-0001", "Parent", "approved") },
          kit: { "sk-0001": workFile("sk-0001", "Child", "approved") },
        },
        (roles) => {
          roles[ROLES.tech]!.harness = harness;
          roles[ROLES.tech]!.conversations = { [harness]: IDS.tech };
        },
      );
      const native = fakeCodex(IDS.tech);
      const kit = {
        ...live(fixture, IDS.kit, fixture.kit),
        wakePorts: { connect: async () => native.client },
      };
      const layout = loadLayout(fixture.root);
      const wakePath = wakeFilePath(layout, ROLES.tech);
      const item = itemOf(kit, KIT, "sk-0001");
      const recipient = { nativeId: IDS.tech, role: ROLES.tech };
      const blocked = { owner: ROLES.tech, reason: "Private blocker details" };
      const work = { kind: "work", ref: `${KIT}:sk-0001` };
      const collect = () => {
        const store = Store.forLayout(TEST_CONTEXT, layout);
        try {
          return readInbox(store, recipient).messages;
        } finally {
          store.close();
        }
      };
      const wakeCount = () =>
        harness === "codex"
          ? native.adds().length
          : existsSync(wakePath)
            ? JSON.parse(readFileSync(wakePath, "utf8")).seq
            : 0;

      workStart(kit, item, { parent: `${GAME}:sg-0001` });
      await wakeWorkNotice(kit, workBlock(kit, item, { reason: "Local check" }));
      expect(wakeCount()).toBe(0);
      const result = await wakeWorkNotice(kit, workBlock(kit, item, blocked));
      expect(result.notice).toMatchObject({ recipient: ROLES.tech });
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
      expect(ready.notice).toMatchObject({ recipient: ROLES.tech });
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
      const guarded = Store.forLayout(TEST_CONTEXT, layout);
      const { question } = openQuestion(guarded, recipient, { title: "Hold for this answer" });
      guarded.close();
      const later = await wakeWorkNotice(
        kit,
        workBlock(kit, item, { ...blocked, reason: "New cause" }),
      );
      expect(later.notice?.recipient).toBe(ROLES.tech);
      expect(wakeCount()).toBe(2);
      workUnblock(kit, item);
      const clear = Store.forLayout(TEST_CONTEXT, layout);
      cancelQuestion(clear, recipient, question.id, "No decision needed");
      clear.close();
      await wakeWorkNotice(kit, later);
      expect(wakeCount()).toBe(2);
      expect(collect().some(({ id }) => id === later.notice?.id)).toBe(true);
    },
  );

  it("attributes each write to its caller: the owner's session or the operator", () => {
    const fixture = kitFixture();
    const operator = live(fixture);
    const sk = itemOf(operator, KIT, "sk-0001");
    expect(code(() => workStart(live(fixture, IDS.tech), sk))).toBe("not-owner");
    expect(workStart(operator, sk)).toMatchObject({
      app: KIT,
      duplicate: false,
      owner: KIT,
      record: { owner: KIT, repository: KIT, state: "started" },
    });
    expect(workStart(live(fixture, IDS.kit), sk).duplicate).toBe(true);
    // In a game, the design area names the owner unless the front matter says otherwise.
    const sg = (id: string) => itemOf(operator, GAME, id);
    expect(code(() => workStart(live(fixture, IDS.art), sg("sg-0001")))).toBe("not-owner");
    expect(workStart(live(fixture, IDS.tech), sg("sg-0001")).owner).toBe(ROLES.tech);
    expect(code(() => workStart(live(fixture, IDS.tech), sg("sg-0002")))).toBe("not-owner");
    expect(workStart(live(fixture, IDS.art), sg("sg-0002")).owner).toBe(ROLES.art);
    expect(workStart(live(fixture, IDS.art), sg("sg-0003")).owner).toBe(ROLES.art);
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    try {
      expect(store.events({ kinds: ["work.started"] }).map(({ actor }) => actor)).toEqual([
        OPERATOR_ACTOR,
        { nativeId: IDS.tech, role: ROLES.tech },
        { nativeId: IDS.art, role: ROLES.art },
        { nativeId: IDS.art, role: ROLES.art },
      ]);
    } finally {
      store.close();
    }
  });

  it("rejects an invalid explicit owner instead of inferring the sole role", () => {
    const fixture = liveFixture({
      kit: {
        "sk-0001": workFile("sk-0001", "Missing", "approved", { owner: "" }),
        "sk-0002": workFile("sk-0002", "List", "approved", { owner: `[${KIT}]` }),
        "sk-0003": workFile("sk-0003", "Other", "approved", { owner: ROLES.tech }),
      },
    });
    const operator = live(fixture);
    for (const id of ["sk-0001", "sk-0002", "sk-0003"]) {
      expect(code(() => workStart(operator, itemOf(operator, KIT, id)))).toBe("owner-unresolved");
    }
  });

  it("resolves owner as an address of the item's app", () => {
    const fixture = liveFixture({
      game: {
        "sg-0001": workFile("sg-0001", "Bare role name", "approved", { owner: "art" }),
        "sg-0002": workFile("sg-0002", "Full address", "approved", { owner: ROLES.art }),
        "sg-0003": workFile("sg-0003", "No default", "approved", { owner: GAME }),
      },
      kit: { "sk-0001": workFile("sk-0001", "App address", "approved", { owner: KIT }) },
    });
    const operator = live(fixture);
    const sg = (id: string) => itemOf(operator, GAME, id);
    for (const id of ["sg-0001", "sg-0003"]) {
      expect(code(() => workShow(operator, sg(id)))).toBe("owner-unresolved");
      expect(code(() => workStart(operator, sg(id)))).toBe("owner-unresolved");
    }
    expect(workShow(operator, sg("sg-0002")).owner).toBe(ROLES.art);
    expect(workStart(operator, itemOf(operator, KIT, "sk-0001")).owner).toBe(KIT);
  });

  it("starts a proposed or approved item on local main, not the working tree", () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    const sk = (id: string) => itemOf(kit, KIT, id);
    expect(code(() => workStart(kit, sk("sk-0003")))).toBe("work-not-open");
    expect(code(() => workStart(kit, sk("sk-0009")))).toBe("work-file-missing");
    // A status change only on a branch does not count.
    commit(fixture.kit, "Branch point", {});
    git(fixture.kit, "checkout", "-q", "-b", "feature");
    commit(fixture.kit, "Reopen on a branch", {
      "docs/work/sk-0003.md": workFile("sk-0003", "Done item", "proposed"),
    });
    expect(code(() => workStart(kit, sk("sk-0003")))).toBe("work-not-open");
    git(fixture.kit, "checkout", "-q", "main");
    git(fixture.kit, "merge", "-q", "--ff-only", "feature");
    expect(workStart(kit, sk("sk-0003")).record.state).toBe("started");
    expect(workStart(kit, sk("sk-0002")).record.state).toBe("started");
  });

  it("reads the store's hold records: work, role and app scopes, set and imported", () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const tech = live(fixture, IDS.tech);
    const sk = itemOf(kit, KIT, "sk-0001");
    const sg = itemOf(kit, GAME, "sg-0001");
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    const coordinator = { nativeId: IDS.coordinator, role: ROLES.coordinator };
    const kitActor = { nativeId: IDS.kit, role: KIT };
    const holdIds = () => workShow(kit, sk).holds.map((hold) => hold.id);
    setHold(store, coordinator, { id: "h-work", reason: "Waiting", scope: "work:sk-0001" });
    setHold(store, kitActor, { id: "h-role", reason: "Paused", scope: "role" });
    setHold(store, coordinator, { id: "h-app", reason: "Cutover", scope: `app:${GAME}` });
    setHold(store, coordinator, { id: "h-other", reason: "Other", scope: "work:sk-0002" });
    store.append({
      actor: coordinator,
      key: "hold.imported:approval-ledger:test",
      kind: "hold.imported",
      payload: {
        entries: ["entry-1"],
        id: "approval-ledger:hold-1",
        owner: null,
        reason: "Imported",
        source: "approval-ledger",
        state: "preserved",
        work: [{ id: "sk-0001", repository: KIT }],
      },
    });
    expect(holdIds()).toEqual(["h-work", "h-role", "approval-ledger:hold-1"]);
    expect(code(() => workStart(kit, sk))).toBe("work-held");
    expect(code(() => workStart(tech, sg))).toBe("work-held");
    releaseHold(store, coordinator, "h-app");
    expect(workStart(tech, sg).record.state).toBe("started");
    releaseHold(store, coordinator, "h-work");
    releaseHold(store, kitActor, "h-role");
    // The imported hold has no owner, so no binding can release it and it still covers the item.
    expect(code(() => releaseHold(store, kitActor, "approval-ledger:hold-1"))).toBe("not-owner");
    expect(code(() => workStart(kit, sk))).toBe("work-held");
    store.close();
  });

  it("fences only exact Codex question dependencies and releases them on the explicit answer", () => {
    const fixture = kitFixture();
    const tech = live(fixture, IDS.tech);
    const art = live(fixture, IDS.art);
    const host = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    const actor = { nativeId: IDS.art, role: ROLES.art };
    const blocked = itemOf(tech, GAME, "sg-0001");
    openQuestion(host, actor, {
      codex: { thread: IDS.art },
      dependsOn: [{ id: blocked.id, repository: GAME }],
      id: "q-required",
      title: "Which technical option?",
    });
    expect(workShow(tech, blocked).pendingQuestions).toEqual(["q-required"]);
    expect(code(() => workStart(tech, blocked))).toBe("work-question-pending");
    expect(workStart(art, itemOf(art, GAME, "sg-0002")).record.state).toBe("started");
    recordQuestionAnswer(TEST_HOST, host, actor, "q-required", {
      text: "Use the first option.",
      work: "sg-0002",
    });
    expect(workStart(tech, blocked).record.state).toBe("started");
    host.close();
  });

  it("exits 0 for an AI review the configuration turns off", async () => {
    const fixture = kitFixture();
    const io = liveIo(fixture, fixture.kit);
    expect(await main(io, ["work", "ai-review", "sk-0001"]), io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toEqual({ schema: 1, status: "off" });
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
    workStart(kit, itemOf(kit, KIT, "sk-0001"));
    const io = liveIo(fixture, candidate);
    const withProvider = {
      ...io,
      env: { ...io.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${io.env.PATH}` },
    };
    expect(await main(withProvider, ["work", "ai-review", "sk-0001"])).toBe(EXIT_INVALID);
    expect(io.output().err).toBe("");
    expect(JSON.parse(io.output().out)).toMatchObject({ status: "findings" });
    // A provider failure stays transient: exit 1 with its code on stderr.
    commit(candidate, "Fix", { "change.txt": "fixed diff" });
    writeFileSync(join(bin, "codex"), "#!/usr/bin/env node\nprocess.exit(1);\n", { mode: 0o700 });
    const failed = liveIo(fixture, candidate);
    const env = { ...failed.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${failed.env.PATH}` };
    expect(await main({ ...failed, env }, ["work", "ai-review", "sk-0001"])).toBe(EXIT_INVALID);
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
    workStart(kit, item);
    expect(code(() => workReady(kit, item))).toBe("ai-review-required");
    expect(code(() => workReady(live(fixture), item))).toBe("work-checkout-mismatch");
    const io = liveIo(fixture, cwd);
    // A Codex caller's review runs the Codex provider.
    const withProvider = {
      ...io,
      env: { ...io.env, CODEX_THREAD_ID: IDS.kit, PATH: `${bin}:${io.env.PATH}` },
    };
    const exit = await main(withProvider, ["work", "ai-review", item.id]);
    expect(exit, JSON.stringify(io.output())).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect(workReady(kit, item).record.state).toBe("ready");
    commit(candidate, "Different candidate", { "change.txt": "new change" });
    expect(code(() => workReady(kit, item))).toBe("ai-review-required");
  });

  it("blocks, unblocks, readies and records stage commits", () => {
    const fixture = kitFixture();
    const kit = live(fixture, undefined, fixture.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    expect(code(() => workReady(kit, item))).toBe("work-not-started");
    workStart(kit, item);
    const blocked = workBlock(kit, item, { owner: ROLES.coordinator, reason: "Needs a pin" });
    expect(blocked.record).toMatchObject({
      block: { owner: ROLES.coordinator, reason: "Needs a pin" },
      state: "blocked",
    });
    expect(
      workBlock(kit, item, { owner: ROLES.coordinator, reason: "Needs a pin" }).duplicate,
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
    const evidence = workCommit(kit, item, { ref: "ci:run-1", sha: SHA, stage: "merged" });
    expect(evidence.record.evidence).toMatchObject([
      { ref: "ci:run-1", sha: SHA, source: null, stage: "merged" },
    ]);
    expect(
      workCommit(kit, item, { ref: "ci:run-1", sha: SHA.toUpperCase(), stage: "merged" }).duplicate,
    ).toBe(true);
    expect(code(() => workCommit(kit, item, { sha: "nothex", stage: "merged" }))).toBe(
      "invalid-sha",
    );
    expect(
      code(() => workCommit(live(fixture, IDS.tech), item, { sha: SHA, stage: "merged" })),
    ).toBe("not-owner");
    expect(workHistoryOf(kit, item).events.map((event) => event.kind)).toEqual([
      "work.started",
      "work.blocked",
      "work.unblocked",
      "work.ready",
      "work.evidence",
    ]);
  });

  it("verifies the recorded merge on main and its CI, then closes the item", async () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    const path = join(fixture.kit, "docs/work/sk-0001.md");
    const approved = readFileSync(path, "utf8");
    const verify = () => workVerify(kit, item, NO_CI);
    workStart(kit, item);
    expect(await refusal(verify)).toBe("work-merge-unobserved");
    expect(workHistoryOf(kit, item).events.map(({ kind }) => kind)).toEqual(["work.started"]);

    const sha = commit(fixture.kit, "Land sk-0001", {
      "src/change.ts": "export const value = 1;\n",
    });
    workCommit(kit, item, { sha, stage: "merged" });
    // CI runs that have not passed leave the item open and report their state.
    const pending = {
      runs: [{ name: "build", state: "pending" as const }],
      sha,
      state: "pending" as const,
    };
    expect(
      await workVerify(kit, item, (merged) => Promise.resolve({ ...pending, sha: merged })),
    ).toEqual({
      app: KIT,
      ci: pending,
      id: item.id,
      owner: expect.any(String),
      schema: 1,
      workFile: { path: expect.stringContaining("sk-0001.md"), status: expect.any(String) },
    });
    expect(workHistoryOf(kit, item).events.map(({ kind }) => kind)).toEqual([
      "work.started",
      "work.evidence",
    ]);
    const finished = await verify();
    expect(finished.duplicate).toBe(false);
    expect(finished.record).toMatchObject({ finishedStatus: "done", state: "finished" });
    expect(finished.record.evidence.map(({ stage }) => stage)).toEqual(["merged", "verified"]);
    expect((await verify()).duplicate).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(approved);
    expect(git(fixture.kit, "rev-parse", "main")).toBe(sha);

    const io = liveIo(fixture, fixture.root);
    const exit = await main(io, ["work", "list", "--state", "closed", "--since", "2000-01-01"]);
    expect(exit, io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out).items).toContainEqual(
      expect.objectContaining({ app: KIT, id: item.id, milestone: "done" }),
    );
    expect(code(() => workBlock(kit, item, { reason: "Late" }))).toBe("work-finished");
    // Acceptance stages continue after the item closes.
    expect(workCommit(kit, item, { sha, stage: "published" }).record.evidence).toHaveLength(3);
    // A done file closes from the commit that set it done.
    const done = await workVerify(kit, itemOf(kit, KIT, "sk-0003"), NO_CI);
    expect(done.record).toMatchObject({ startedAt: null, state: "finished" });
  });

  it("reads and verifies work files on the default branch the remote's HEAD names", async () => {
    const fixture = kitFixture();
    git(fixture.kit, "branch", "-m", "main", "trunk");
    nameDefaultBranch(fixture.kit, "trunk");
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    expect(item.app.branch).toBe("trunk");
    workStart(kit, item);
    const sha = commit(fixture.kit, "Land sk-0001", { "src/change.ts": "export const x = 1;\n" });
    workCommit(kit, item, { sha, stage: "merged" });
    expect((await workVerify(kit, item, NO_CI)).record).toMatchObject({ state: "finished" });
    // A done file closes from the commit on the default branch that set it done.
    const done = await workVerify(kit, itemOf(kit, KIT, "sk-0003"), NO_CI);
    expect(done.record).toMatchObject({ state: "finished" });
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
    workStart(kit, item);
    expect(code(() => workReady(kit, item))).toBe("ai-review-required");
    const io = reviewerIo(fixture, fixture.kit, "Approved item");
    expect(await main(io, ["work", "ai-review", item.id]), io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect(workReady(kit, item).record.state).toBe("ready");
  });

  it("refuses a work file that is not valid, naming the cause", () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    const reason = (action: () => unknown) => {
      try {
        action();
        return null;
      } catch (error) {
        return error instanceof ReasonedStoreError
          ? `${error.code}: ${error.reason}`
          : code(action);
      }
    };
    const path = "docs/work/sk-0001.md";
    const approved = readFileSync(join(fixture.kit, path), "utf8");
    commit(fixture.kit, "No front matter", { [path]: "Just prose\n" });
    expect(reason(() => workStart(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: no front matter`,
    );
    commit(fixture.kit, "Bad front matter", { [path]: "---\nid: sk-0001\nnot a field\n---\n" });
    expect(reason(() => workStart(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: line 3: expected "key: value"`,
    );
    commit(fixture.kit, "Another ID", { [path]: approved.replace("id: sk-0001", "id: sk-0009") });
    expect(reason(() => workStart(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: id is sk-0009, not sk-0001`,
    );
    commit(fixture.kit, "A directory", { [path]: null, [`${path}/inner.md`]: approved });
    expect(reason(() => workStart(kit, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: not a regular file`,
    );
    rmSync(join(fixture.kit, path), { recursive: true });
    commit(fixture.kit, "Restore", { [path]: approved });
    expect(workStart(kit, item).record.state).toBe("started");
    expect(code(() => workStart(kit, itemOf(kit, KIT, "sk-0099")))).toBe("work-file-missing");
    // A Git failure reading the file is not a missing file.
    const failing: GitRunner = (cwd, args) => {
      if (args[0] === "cat-file") {
        throw new Error("git-failed: fatal: unable to read https://user:token@example.invalid");
      }
      return kit.git(cwd, args);
    };
    expect(reason(() => workShow({ ...kit, git: failing }, item))).toBe(
      `work-file-invalid: ${path} on refs/heads/main: git-failed: fatal: unable to read https://example.invalid`,
    );
  });

  it("refuses a recorded merge that is not on main", async () => {
    const fixture = kitFixture();
    const kit = live(fixture);
    const item = itemOf(kit, KIT, "sk-0001");
    git(fixture.kit, "checkout", "-q", "-b", "side");
    const sha = commit(fixture.kit, "Side change", { "side.txt": "side\n" });
    git(fixture.kit, "checkout", "-q", "main");
    workCommit(kit, item, { sha, stage: "merged" });
    expect(await refusal(() => workVerify(kit, item, NO_CI))).toBe("work-merge-not-on-main");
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
      payload: {},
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
      workStart(kit, item);
      workReady(kit, item);
      commit(fixture.kit, "Close sk-0011", {
        "docs/work/sk-0011.md": workFile("sk-0011", "Replaced item", status),
      });
      const close = () =>
        status === "cancelled"
          ? Promise.resolve(workCancel(kit, item))
          : workVerify(kit, item, NO_CI);
      if (status === "cancelled") {
        expect(await refusal(() => workVerify(kit, item, NO_CI))).toBe("work-not-done");
      } else {
        expect(code(() => workCancel(kit, item))).toBe("work-not-cancelled");
      }
      const closed = await close();
      expect(closed.workFile.status).toBe(status);
      expect(closed.record).toMatchObject({ state: "finished", ...expected });
      expect((await close()).duplicate).toBe(true);
      const event = workHistoryOf(kit, item).events.at(-1)!;
      expect(event.kind).toBe("work.finished");
      // A done close keeps the payload written before a finish recorded a status.
      expect(event.payload).toEqual({ id: "sk-0011", owner: KIT, repository: KIT, ...payload });
      expect(workShow(kit, item).record).toMatchObject(expected);
    },
  );

  it("requires shipment evidence only when the work file declares a path", async () => {
    const fixture = liveFixture({
      coordinator: {
        "gc-0001": workFile("gc-0001", "Local policy", "done"),
        "gc-0002": workFile("gc-0002", "Published source", "done").replace(
          "status: done",
          "status: done\nshipment: source",
        ),
        "gc-0003": workFile("gc-0003", "Deployed", "done").replace(
          "status: done",
          "status: done\nshipment: deployment",
        ),
      },
    });
    git(fixture.root, "remote", "add", "origin", join(fixture.root, "unused-remote"));
    const context = live(fixture, IDS.coordinator);
    const item = (id: string) => itemOf(context, ROLES.coordinator, id);
    expect((await workVerify(context, item("gc-0001"), NO_CI)).duplicate).toBe(false);
    // Source shipment: the merge must be on the remote's main.
    expect(await refusal(() => workVerify(context, item("gc-0002"), NO_CI))).toBe(
      "work-shipment-unverified",
    );
    expect(workShow(context, item("gc-0002")).record).toBeNull();
    const sha = git(fixture.root, "rev-parse", "HEAD");
    git(fixture.root, "update-ref", "refs/remotes/origin/main", sha);
    expect((await workVerify(context, item("gc-0002"), NO_CI)).record.state).toBe("finished");
    // Deployment shipment: a recorded deployment covering the merge.
    expect(await refusal(() => workVerify(context, item("gc-0003"), NO_CI))).toBe(
      "work-shipment-unverified",
    );
    workCommit(context, item("gc-0003"), { sha, stage: "deployed" });
    expect((await workVerify(context, item("gc-0003"), NO_CI)).record.state).toBe("finished");
  });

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
    expect(await refusal(() => workVerify(kit, item, NO_CI))).toBe("successor-missing");
    expect(workShow(kit, item).record).toBeNull();
  });

  it("refuses to close a declined item", async () => {
    const fixture = liveFixture({
      kit: { "sk-0011": workFile("sk-0011", "Declined item", "declined") },
    });
    const kit = live(fixture, IDS.kit);
    expect(await refusal(() => workVerify(kit, itemOf(kit, KIT, "sk-0011"), NO_CI))).toBe(
      "work-not-done",
    );
  });

  it("links a cross-role child to its parent as a parent edge", () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    const tech = live(fixture, IDS.tech);
    const child = workStart(kit, itemOf(kit, KIT, "sk-0001"), { parent: `${GAME}:sg-0001` });
    expect(child.record.parent).toEqual({ id: "sg-0001", repository: GAME });
    expect(child.owner).toBe(KIT);
    expect(
      code(() => workStart(kit, itemOf(kit, KIT, "sk-0001"), { parent: `${GAME}:sg-0002` })),
    ).toBe("parent-conflict");
    const sg = itemOf(tech, GAME, "sg-0001");
    expect(code(() => workStart(tech, sg, { parent: `${KIT}:sk-0009` }))).toBe("parent-missing");
    expect(code(() => workStart(tech, sg, { parent: "elsewhere:sk-0001" }))).toBe("app-unknown");
    expect(code(() => workStart(tech, sg, { parent: "Not A Ref" }))).toBe("invalid-parent");
    // A bare parent resolves in the app holding the working directory: the root app here.
    expect(code(() => workStart(tech, sg, { parent: "sk-0001" }))).toBe("parent-missing");
    const fromGame = live(fixture, IDS.kit, fixture.game);
    expect(workStart(fromGame, itemOf(kit, KIT, "sk-0001"), { parent: "sg-0001" }).duplicate).toBe(
      true,
    );
    expect(workShow(tech, sg).record).toBeNull();
    workStart(tech, sg);
    expect(workShow(tech, sg).record?.children).toEqual([{ id: "sk-0001", repository: KIT }]);
  });

  it("rebuilds the work projection from the events", () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    const item = itemOf(kit, KIT, "sk-0001");
    workStart(kit, item);
    workBlock(kit, item, { reason: "Waiting" });
    workCommit(kit, item, { sha: SHA, stage: "implemented" });
    const before = workShow(kit, item).record;
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    store.rebuild();
    store.close();
    expect(workShow(kit, item).record).toEqual(before);
  });
});

describe("work commands", () => {
  it("runs start, commit, show and history through the CLI with JSON output", async () => {
    const fixture = kitFixture();
    const run = async (nativeId: string | undefined, ...argv: string[]) => {
      const io = liveIo(fixture, fixture.kit, nativeId);
      const exit = await main(io, argv);
      return { exit, ...io.output() };
    };
    const started = await run(undefined, "work", "start", "sk-0001");
    expect(started.exit, started.err).toBe(EXIT_OK);
    expect(JSON.parse(started.out)).toMatchObject({
      app: KIT,
      record: { state: "started" },
      schema: 1,
    });
    const committed = await run(undefined, "work", "commit", "sk-0001", SHA);
    expect(committed.exit, committed.err).toBe(EXIT_OK);
    const ready = ["--summary", "Validated", "--evidence", "ci:run-1", "--evidence", "ci:run-2"];
    const refused = await run(IDS.tech, "work", "ready", "sk-0001", ...ready);
    expect(refused).toMatchObject({ err: '{"error":"not-owner"}\n', exit: EXIT_REFUSED });
    for (const argv of [
      ["--summary", "Validated"],
      ["--evidence", "ci:run-1"],
      [...ready, "--head", SHA],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(IDS.kit, "work", "ready", "sk-0001", ...argv)).exit, argv.join(" ")).toBe(
        EXIT_USAGE,
      );
    }
    // A release tag shows a release, so `published` is no longer recorded.
    for (const stage of ["landed", "published"]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(IDS.kit, "work", "commit", "sk-0001", SHA, "--stage", stage)).exit).toBe(
        EXIT_USAGE,
      );
    }
    expect((await run(IDS.kit, "work", "start")).exit).toBe(EXIT_USAGE);
    expect((await run(IDS.kit, "work", "finish", "sk-0001")).exit).toBe(EXIT_USAGE);
    expect((await run(IDS.kit, "work", "start", "sk-0001", "--native-id", IDS.kit)).exit).toBe(
      EXIT_USAGE,
    );
    for (const removed of ["merge", "pr"]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(undefined, "work", removed, "sk-0001")).exit).toBe(EXIT_USAGE);
    }
    const show = await run(undefined, "work", "show", `${KIT}:sk-0001`);
    expect(JSON.parse(show.out)).toMatchObject({
      holds: [],
      kind: "file",
      owner: KIT,
      record: { evidence: [{ stage: "implemented" }] },
      workFile: { status: "approved", title: "Approved item" },
    });
    const history = await run(undefined, "work", "history", "sk-0001");
    expect(
      (JSON.parse(history.out) as { events: { kind: string }[] }).events.map((e) => e.kind),
    ).toEqual(["work.started", "work.evidence"]);
    // A bare ID names the app at the working directory; outside every app, none.
    const root = liveIo(fixture, fixture.root);
    expect(await main(root, ["work", "show", "sk-0001"])).toBe(EXIT_REFUSED);
    expect(root.output().err).toBe('{"error":"work-file-missing"}\n');
    const outside = liveIo(fixture, fixture.base);
    expect(await main(outside, ["work", "show", "sk-0001"])).toBe(EXIT_REFUSED);
    expect(outside.output().err).toBe('{"error":"work-app-required"}\n');
  });

  it("refuses configuration problems and reports Git failures as transient", async () => {
    const fixture = kitFixture();
    const layout = loadLayout(fixture.root);
    const run = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      const exit = await main(io, argv);
      return { exit, ...io.output() };
    };
    const show = () => run("work", "show", `${KIT}:sk-0001`);
    expect((await show()).exit).toBe(EXIT_OK);

    const registry = readFileSync(layout.registryFile, "utf8");
    const stale = JSON.parse(registry);
    stale.roles["old-kit"] = stale.roles[KIT];
    writeFileSync(layout.registryFile, JSON.stringify(stale));
    expect(await show()).toMatchObject({
      err: '{"error":"registry-role-unconfigured","reason":"old-kit"}\n',
      exit: EXIT_REFUSED,
    });
    rmSync(layout.registryFile);
    expect(await show()).toMatchObject({
      err: '{"error":"registry-missing"}\n',
      exit: EXIT_REFUSED,
    });
    writeFileSync(layout.registryFile, registry);

    const protocol = join(layout.varDir, "work-protocol.json");
    writeFileSync(protocol, '{"schema":99}');
    expect(await run("work", "start", `${KIT}:sk-0001`)).toMatchObject({
      err: expect.stringContaining('{"error":"external-state-root","reason":"move '),
      exit: EXIT_REFUSED,
    });
    rmSync(protocol);

    // A Git failure inside the app's repository is transient; no repository or no directory is not.
    const context = live(fixture);
    const kit = realpathSync(fixture.kit);
    const broken: GitRunner = (cwd, args) => {
      if (cwd.startsWith(kit)) {
        throw new Error("git-failed: fatal: index file corrupt");
      }
      return context.git(cwd, args);
    };
    const failing = { ...context, apps: listApps(broken, layout), git: broken };
    let failure: unknown;
    try {
      workShow(failing, itemOf(failing, KIT, "sk-0001"));
    } catch (error) {
      failure = error;
    }
    expect(classify(failure)).toEqual({
      exit: EXIT_INVALID,
      message: "app-git-failed: git-failed: fatal: index file corrupt",
    });
    const unavailable = { err: '{"error":"app-unavailable"}\n', exit: EXIT_REFUSED };
    renameSync(join(fixture.kit, ".git"), join(fixture.base, "kit.git"));
    expect(await show()).toMatchObject(unavailable);
    renameSync(fixture.kit, join(fixture.base, "moved-kit"));
    expect(await show()).toMatchObject(unavailable);
  });

  it("lists the open items with their milestones, or every item matching a description", async () => {
    const fixture = kitFixture();
    const run = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      const exit = await main(io, argv);
      return { exit, ...io.output() };
    };
    const all = await run("work", "list");
    expect(all.exit, all.err).toBe(EXIT_OK);
    const listed = JSON.parse(all.out) as {
      items: { app: string; id: string; kind: string; milestone: string }[];
      complete: boolean;
    };
    expect(listed.complete).toBe(true);
    expect(listed.items.map(({ app, id }) => `${app}:${id}`)).toEqual([
      `${GAME}:sg-0001`,
      `${GAME}:sg-0002`,
      `${GAME}:sg-0003`,
      `${KIT}:sk-0001`,
      `${KIT}:sk-0002`,
    ]);
    expect(JSON.parse((await run("work", "list", "sk-0003")).out).items).toMatchObject([
      { kind: "file", milestone: "done", owner: KIT },
    ]);
    expect(listed.items.find(({ id }) => id === "sg-0003")).toMatchObject({ owner: ROLES.art });
    const found = JSON.parse((await run("work", "list", "Owned item")).out);
    expect(found).toMatchObject({ match: "title", query: "Owned item", status: "match" });
    expect(found.items.map(({ id }: { id: string }) => id)).toEqual(["sg-0003"]);
    expect(JSON.parse((await run("work", "list", "nothing here")).out).status).toBe("no-match");
    // A store refusal a retry cannot clear ends the partial list with its own code.
    const pointer = join(loadLayout(fixture.root).varDir, "work-protocol.json");
    writeFileSync(pointer, "{}\n");
    const pointed = await run("work", "list");
    expect(pointed).toMatchObject({ exit: EXIT_REFUSED });
    expect(JSON.parse(pointed.err)).toMatchObject({ error: "external-state-root" });
    expect(JSON.parse(pointed.out)).toMatchObject({
      complete: false,
      store: { reason: "external-state-root", status: "unavailable" },
    });
  });
});

describe("closed work history", () => {
  function imported(id: string, origin: string): ImportedRequest {
    return {
      id,
      kind: "request",
      owner: KIT,
      question: null,
      reason: null,
      requiredOwner: null,
      source: { origin, reference: null },
      state: "open",
      summary: `Fixture ${id}`,
      updatedAt: "2026-11-01T00:00:00.000Z",
      work: [],
    };
  }

  it("lists the items and requests closed since a time, newest first, and audits them", async () => {
    const fixture = kitFixture();
    commit(fixture.kit, "Close an item the coordinator approved", {
      "docs/work/sk-0004.md": workFile("sk-0004", "Coordinator item", "done", {
        approved: "game-coordinator, 2026-11-01",
      }),
    });
    const store = Store.forLayout(TEST_CONTEXT, loadLayout(fixture.root));
    try {
      const importer = { nativeId: null, role: ROLES.coordinator };
      appendImportedRequest(store, importer, imported("request-open", "native-user"));
      for (const [id, origin] of [
        ["request-role", "owner-attested"],
        ["request-user", "native-user"],
      ] as const) {
        appendImportedRequest(store, importer, imported(id, origin));
        appendClosedRequest(store, { nativeId: null, role: KIT }, { id, reason: "Handled" });
      }
    } finally {
      store.close();
    }
    const run = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      const exit = await main(io, ["work", "list", ...argv]);
      return { exit, ...io.output() };
    };
    const ids = (entries: readonly { id: string }[]) => entries.map(({ id }) => id);

    const closed = await run("--state", "closed", "--since", "2026-11-01");
    expect(closed.exit, closed.err).toBe(EXIT_OK);
    const listed = JSON.parse(closed.out);
    expect(listed).toMatchObject({
      audit: false,
      complete: true,
      since: "2026-11-01T00:00:00.000Z",
      status: "listed",
    });
    expect(ids(listed.items)).toEqual(["sk-0004", "sk-0003"]);
    expect(listed.items[0]).toEqual({
      app: KIT,
      blocked: false,
      closedAt: expect.any(String),
      id: "sk-0004",
      kind: "file",
      milestone: "done",
      owner: KIT,
      title: "Coordinator item",
    });
    expect(ids(listed.requests)).toEqual(["request-role", "request-user"]);
    expect(listed.requests[0]).toMatchObject({ app: KIT, closedAt: TEST_CLOCK().toISOString() });

    const audit = JSON.parse(
      (await run("--state", "closed", "--since", "2026-11-01", "--audit")).out,
    );
    expect([ids(audit.items), ids(audit.requests)]).toEqual([["sk-0003"], ["request-user"]]);
    const later = JSON.parse(
      (await run("--state", "closed", "--since", listed.items[0].closedAt)).out,
    );
    expect(ids(later.items)).toEqual(["sk-0004"]);
    const future = JSON.parse((await run("--state", "closed", "--since", "2100-01-01")).out);
    expect([future.items, future.requests]).toEqual([[], []]);
    // Without --state closed, the list holds the open items and open requests.
    const open = JSON.parse((await run()).out);
    expect(ids(open.items)).not.toContain("sk-0003");
    expect(open.items.find(({ id }: { id: string }) => id === "sk-0001")).toMatchObject({
      closedAt: null,
    });
    expect(ids(open.requests)).toEqual(["request-open"]);
    // Without --since, every closed item lists.
    const ever = JSON.parse((await run("--state", "closed")).out);
    expect([ids(ever.items), ever.since]).toEqual([["sk-0004", "sk-0003"], null]);
    expect(JSON.parse((await run("--state", "open")).out).items).toEqual(open.items);
    for (const argv of [
      ["--state", "done"],
      ["--since", "2026-11-01"],
      ["--audit"],
      ["--state", "open", "--audit"],
      ["Done item", "--state", "closed"],
      ["Done item", "--state", "open"],
      ["--state", "closed", "--since", "2026-11-01T09:00"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(...argv)).exit, argv.join(" ")).toBe(EXIT_USAGE);
    }
  });

  it("shows a store record whose work file left the default branch", () => {
    const fixture = kitFixture();
    const kit = live(fixture, IDS.kit);
    workStart(kit, itemOf(kit, KIT, "sk-0001"));
    commit(fixture.kit, "Remove the started item", { "docs/work/sk-0001.md": null });
    expect(workShow(kit, itemOf(kit, KIT, "sk-0001"))).toMatchObject({
      holds: [],
      owner: KIT,
      record: { id: "sk-0001", state: "started" },
      workFile: null,
    });
    commit(fixture.kit, "Remove the proposed item", { "docs/work/sk-0002.md": null });
    expect(code(() => workShow(kit, itemOf(kit, KIT, "sk-0002")))).toBe("work-file-missing");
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
          "game-coordinator": { path: "." },
          [GAME]: {
            defaultRole: "tech",
            name: "Sample",
            path: `../${GAME}`,
            roles: ["art", "tech"],
          },
          [KIT]: { path: `../${KIT}` },
        },
        schema: 2,
      })}\n`,
    });
    return fixture;
  }

  it("selects the app from the working directory and keeps each app's items apart", async () => {
    const fixture = monorepo();
    const alpha = live(fixture, undefined, join(fixture.root, "apps/alpha/docs"));
    expect(alpha.apps.map(({ id, within }) => [id, within])).toEqual([
      ["alpha", "apps/alpha"],
      ["beta", "apps/beta"],
      ["game-coordinator", ""],
      [GAME, ""],
      [KIT, ""],
    ]);
    const io = liveIo(fixture, join(fixture.root, "apps/alpha"));
    expect(await main(io, ["work", "start", "al-0001"]), io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({
      app: "alpha",
      owner: "alpha",
      workFile: { path: "apps/alpha/docs/work/al-0001.md" },
    });
    const beta = liveIo(fixture, join(fixture.root, "apps/beta"));
    expect(await main(beta, ["work", "start", "al-0001"])).toBe(EXIT_REFUSED);
    expect(beta.output().err).toBe('{"error":"work-file-missing"}\n');
    expect(workStart(alpha, itemOf(alpha, "beta", "be-0001")).app).toBe("beta");
    const sha = git(fixture.root, "rev-parse", "HEAD");
    workCommit(alpha, itemOf(alpha, "alpha", "al-0001"), { sha, stage: "merged" });
    const closed = await workVerify(alpha, itemOf(alpha, "alpha", "al-0001"), NO_CI);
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
    updateRegistry(TEST_CLOCK, loadLayout(fixture.root), 1, (draft) => {
      draft.roles.alpha = {
        conversations: { claude: ALPHA },
        harness: "codex",
        ownership: "active",
      };
    });
    const candidate = candidateWorktree(fixture, fixture.root);
    const sha = commit(candidate, "Candidate", { "apps/alpha/change.txt": "candidate diff" });
    const cwd = join(candidate, "apps/alpha");
    const alpha = live(fixture, undefined, cwd);
    const item = itemOf(alpha, "alpha", "al-0001");
    workStart(alpha, item);
    expect(code(() => workReady(alpha, item))).toBe("ai-review-required");
    const io = reviewerIo(fixture, cwd, "Alpha item");
    expect(await main(io, ["work", "ai-review", "al-0001"]), io.output().err).toBe(EXIT_OK);
    expect(JSON.parse(io.output().out)).toMatchObject({ sha, status: "passed" });
    expect(workReady(alpha, item).record.state).toBe("ready");
  });

  it("writes a question's decision line into its app's work file, not the checkout root's", async () => {
    const fixture = monorepo();
    const layout = loadLayout(fixture.root);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.roles.alpha = {
        conversations: { claude: ALPHA },
        ownership: "active",
      };
    });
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
    expect(JSON.parse(opened.out).question).toMatchObject({ role: "alpha", work: "al-0001" });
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
      game: { "sg-0003": workFile("sg-0003", "Owned item", "approved", { owner: ROLES.art }) },
    });
    const painter = `${GAME}/painter`;
    const run = async (...argv: string[]) => {
      const io = liveIo(fixture, fixture.root);
      const exit = await main(io, argv);
      return { exit, ...io.output() };
    };
    const renamed = await run("role", "rename", ROLES.art, painter);
    expect(renamed.exit, renamed.err).toBe(EXIT_OK);
    // The rewritten work file is not committed and the configuration records no former name.
    git(fixture.game, "checkout", "--", ".");
    const config = JSON.parse(readFileSync(join(fixture.root, "coordination-kit.json"), "utf8"));
    expect(config).not.toHaveProperty("renamed");
    expect(readFileSync(join(fixture.game, "docs/work/sg-0003.md"), "utf8")).toContain(
      `owner: ${ROLES.art}\n`,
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
