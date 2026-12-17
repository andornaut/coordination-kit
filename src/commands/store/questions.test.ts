import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { wakeFilePath } from "../../adapters/claude/wakeFile.ts";
import { main } from "../../cli.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { makeFixture, TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { createRegistry, readRegistry, updateRegistry } from "../../registry/index.ts";
import type { StoreGeneration } from "../../store/context.ts";
import { Store } from "../../store/db.ts";
import { dependentQuestions } from "../../store/decisions/codexQuestions.ts";
import { ART, COORDINATOR, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { holdSet } from "./questions.ts";
import { generationIo } from "./selected.ts";

const TECH_ROLE = "archies-dog-walks/tech";
const ART_ROLE = "archies-dog-walks/art";
const OTHER = "00000000-0000-4000-8000-0000000000e9";
const ROTATED = "00000000-0000-4000-8000-0000000000f1";

const WORK_FILE = `---
id: ag-0001
title: "Pick the palette"
status: approved
approved: user, 2026-11-18
design: art
---

## Scope

Pick the palette.

## Decisions

None yet.

## Outcome

Pending.
`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: tmpdir(),
      PATH: process.env.PATH,
    },
  }).trim();
}

/** The game repository on `main` with one work file, and the tech role's worktree on `tech`. */
function gameRepository(base: string): string {
  const repo = join(base, "archies-dog-walks");
  mkdirSync(join(repo, "docs", "work"), { recursive: true });
  writeFileSync(join(repo, "docs", "work", "ag-0001.md"), WORK_FILE);
  writeFileSync(join(repo, ".gitignore"), ".worktrees/\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Approve ag-0001");
  git(repo, "worktree", "add", "-q", "-b", "tech", ".worktrees/tech", "main");
  return repo;
}

function cli(root: string, cwd: string, env: NodeJS.ProcessEnv) {
  return async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await main(
      { cwd, env, err: (text) => (err += text), out: (text) => (out += text) },
      ["--root", root, ...argv],
    );
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(out) as Record<string, unknown>;
    } catch {
      // Usage text is not JSON.
    }
    return { code, err, json, out };
  };
}

function pendingHint(id: string, role = TECH_ROLE): string {
  return (
    `Hint: question ${id} stays pending, and its wake guard withholds send-time wakes to ` +
    `${role} until ${role} answers or cancels it.\n`
  );
}

function setup() {
  const fixture = storeFixture();
  const env = (id: string) => ({ CLAUDE_CODE_SESSION_ID: id, PATH: process.env.PATH });
  return {
    ...fixture,
    art: cli(fixture.root, fixture.base, { CODEX_THREAD_ID: ART, PATH: process.env.PATH }),
    coordinator: cli(fixture.root, fixture.base, env(COORDINATOR)),
    reader: cli(fixture.root, fixture.base, { PATH: process.env.PATH }),
    stranger: cli(fixture.root, fixture.base, env(OTHER)),
    tech: cli(fixture.root, fixture.base, env(TECH)),
  };
}

describe("question commands", () => {
  it("records role-attributed prompts without native bindings and answers as the recorded owner", async () => {
    const { reader, root } = setup();
    const layout = loadLayout(root);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      delete draft.roles[ART_ROLE]!.conversations.codex;
    });
    const id = "q-workspace";
    const opened = await reader(
      "question",
      "open",
      id,
      "--role",
      ART_ROLE,
      "--title",
      "Choose?",
      "--option",
      "Proceed",
      "--option",
      "Pause",
      "--depends-on",
      `${GAME}:ag-0001`,
    );
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      question: {
        dependsOn: [{ id: "ag-0001", repository: GAME }],
        role: ART_ROLE,
        state: "pending",
      },
    });
    const store = Store.readLayout(TEST_CONTEXT, layout)!;
    try {
      expect(dependentQuestions(store, { id: "ag-0001", repository: GAME })).toEqual([id]);
      expect(store.eventByKey(`question.opened:${id}`)?.actor).toEqual({
        nativeId: null,
        role: ART_ROLE,
      });
    } finally {
      store.close();
    }
    expect(
      (await reader("question", "answer", id, "--role", TECH_ROLE, "--text", "Proceed")).err,
    ).toContain("not-owner");
    expect((await reader("question", "answer", id, "--text", "Proceed")).json).toMatchObject({
      question: { role: ART_ROLE, state: "answered" },
    });
  });

  it("uses the repository role default and keeps policy approval mandatory", async () => {
    const { reader, root } = setup();
    execFileSync("git", ["config", "--local", "coordination-kit.role", TECH_ROLE], { cwd: root });
    const held = await reader("hold", "set", "h-default", "--app", GAME, "--reason", "Pause");
    expect(held.json).toMatchObject({ hold: { role: TECH_ROLE, state: "active" } });
    expect((await reader("hold", "release", "h-default")).json).toMatchObject({
      hold: { role: TECH_ROLE, state: "released" },
    });
    const policy = [
      "hold",
      "policy-set",
      "policy-default",
      "--role",
      ART_ROLE,
      "--reason",
      "Pause",
    ];
    expect((await reader(...policy)).code).toBe(EXIT_USAGE);
    expect((await reader(...policy, "--approval", "request-1")).json).toMatchObject({
      hold: { policy: { issuer: TECH_ROLE, approval: "request-1" } },
    });
    expect(
      (await reader("hold", "policy-release", "policy-default", "--approval", "request-2")).json,
    ).toMatchObject({ hold: { policy: { releaseApproval: "request-2" }, state: "released" } });
  });

  it("fences open, answer and cancel to the owning role's binding", async () => {
    const { coordinator, reader, stranger, tech } = setup();
    expect((await reader("question", "open", "--title", "Ship it?")).err).toContain(
      "role-required",
    );
    expect((await stranger("question", "open", "--title", "Ship it?")).err).toContain(
      "role-required",
    );
    const opened = await tech("question", "open", "--title", "Ship it?", "--work", "ag-0001");
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      duplicate: false,
      question: { id: "q-archies-dog-walks-tech-1", role: TECH_ROLE, state: "pending" },
      schema: 1,
    });
    const id = "q-archies-dog-walks-tech-1";
    const refusals = await Promise.all([
      coordinator("question", "answer", id, "--work", "ag-0001", "--text", "Yes."),
      coordinator("question", "cancel", id, "--reason", "Not needed"),
    ]);
    expect(
      await coordinator("question", "answer", id, "--work", "ag-0001", "--text", "Yes."),
    ).toEqual(refusals[0]);
    expect(refusals.map(({ code }) => code)).toEqual([EXIT_INVALID, EXIT_INVALID]);
    expect(refusals.map(({ err }) => err)).toEqual([
      `coordination-kit: not-owner\n${pendingHint(id)}`,
      "coordination-kit: not-owner\n",
    ]);
    const listed = await reader("question", "list", "--state", "pending");
    expect(listed.json).toMatchObject({ questions: [{ id, state: "pending" }] });
    const cancelled = await tech("question", "cancel", id, "--reason", "Not needed");
    expect(cancelled.json).toMatchObject({
      question: { state: "cancelled" },
      wake: { status: "none" },
    });
    expect((await reader("question", "list", "--state", "bogus")).code).toBe(2);
  });

  it("takes options as repeated --option labels, not an input file", async () => {
    const { tech } = setup();
    const opened = await tech(
      "question",
      "open",
      "--title",
      "Ship?",
      "--option",
      "Ship",
      "--option",
      "Wait",
    );
    expect(opened.json).toMatchObject({
      question: { options: [{ label: "Ship" }, { label: "Wait" }] },
    });
    expect((await tech("question", "open", "--title", "x", "--options-file", "o.json")).code).toBe(
      2,
    );
  });

  it("persists a Codex prompt before presentation and shows it on resume", async () => {
    const { art, coordinator, reader } = setup();
    const title = "Choose the palette.\nWhich option should ship?";
    const opts = [
      '{ "label": "Warm", "description": "High saturation" }',
      '{ "label": "Cool", "description": "Low saturation" }',
    ];
    const opened = await art(
      "question",
      "open",
      "q-codex",
      "--title",
      title,
      "--option-json",
      opts[0]!,
      "--option-json",
      opts[1]!,
      "--depends-on",
      `${GAME}:ag-0001`,
    );
    expect(opened.json).toMatchObject({
      question: {
        codex: { dependsOn: [{ id: "ag-0001", repository: GAME }], native: null, thread: ART },
        options: [
          { description: "High saturation", label: "Warm" },
          { description: "Low saturation", label: "Cool" },
        ],
        title,
      },
    });
    await coordinator("msg", "send", "--to", ART_ROLE, "--body", "Independent work.");
    expect((await art("session", "start")).json).toMatchObject({
      questionRecovery: { pending: [{ id: "q-codex", title }], unread: 1 },
    });
    expect((await reader("question", "list", "--state", "pending")).json).toMatchObject({
      questions: [{ id: "q-codex", state: "pending" }],
    });
  });

  it("keeps a Claude question pending until its owner records an explicit user answer", async () => {
    const { reader, tech } = setup();
    const id = "q-claude";
    const title = "Choose the palette.\nWhich option should ship?";
    const question = {
      id,
      options: [{ label: "Warm" }, { label: "Cool" }],
      role: TECH_ROLE,
      state: "pending",
      title,
    };
    const opened = await tech(
      "question",
      "open",
      id,
      "--title",
      title,
      "--option",
      "Warm",
      "--option",
      "Cool",
    );
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({ question });
    const answer = ["question", "answer", id, "--text", "Warm"];
    const refused = await tech(...answer, "--by", TECH_ROLE);
    expect(refused.err).toBe(`coordination-kit: invalid-by\n${pendingHint(id)}`);
    expect((await reader("question", "list", "--state", "pending")).json).toMatchObject({
      questions: [question],
    });
    expect((await tech(...answer)).json).toMatchObject({
      question: { ...question, answer: { by: "user", text: "Warm" }, state: "answered" },
    });
  });

  it("rejects removed question commands", async () => {
    const { art } = setup();
    expect((await art("question", "open", "q-gone", "--title", "Gone?")).code).toBe(EXIT_OK);
    for (const argv of [
      ["attach", "q-gone", "--turn", "t", "--item", "i", "--index", "0"],
      ["reask", "q-gone"],
      ["reconcile", "q-gone"],
      ["close-legacy", "q-gone", "--reason", "Closed.", "--approval", "user-1"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await art("question", ...argv);
      expect([result.code, result.json], argv[0]).toEqual([EXIT_USAGE, null]);
    }
  });

  it("lets the owner answer or cancel Codex questions with or without evidence after moving", async () => {
    const { art, base, coordinator, layout, root } = setup();
    const open = (id: string) =>
      art("question", "open", id, "--title", `${id}?`, "--depends-on", `${GAME}:ag-0001`);
    const opened = await Promise.all(["q-answer", "q-cancel", "q-legacy"].map(open));
    expect(opened.map(({ code }) => code)).toEqual([EXIT_OK, EXIT_OK, EXIT_OK]);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.roles[ART_ROLE] = {
        ...draft.roles[ART_ROLE]!,
        conversations: { claude: ROTATED, codex: ART },
        harness: "claude",
      };
    });
    const moved = cli(root, base, { CLAUDE_CODE_SESSION_ID: ROTATED, PATH: process.env.PATH });
    const verbs: readonly (readonly string[])[] = [
      ["answer", "q-answer", "--work", "ag-0001", "--text", "Yes."],
      ["cancel", "q-cancel", "--reason", "Not needed."],
      ["cancel", "q-legacy", "--reason", "Closed.", "--approval", "user-1"],
    ];
    const refused = await Promise.all(verbs.map((verb) => coordinator("question", ...verb)));
    expect(refused.map(({ err }) => err)).toEqual([
      `coordination-kit: not-owner\n${pendingHint("q-answer", ART_ROLE)}`,
      "coordination-kit: not-owner\n",
      "coordination-kit: not-owner\n",
    ]);
    const results = await Promise.all(verbs.map((verb) => moved("question", ...verb)));
    expect(results.map(({ code, err }) => [code, err])).toEqual(verbs.map(() => [EXIT_OK, ""]));
    expect(results.map(({ json }) => (json!.question as { state: string }).state)).toEqual([
      "answered",
      "cancelled",
      "cancelled",
    ]);
    expect(results[1]!.json).not.toHaveProperty("approval");
    expect(results[2]!.json).toMatchObject({ approval: "user-1", duplicate: false });
    const retry = await moved("question", ...verbs[2]!);
    expect(retry.json).toMatchObject({ approval: "user-1", duplicate: true });
    const changed = await moved("question", ...verbs[1]!, "--approval", "user-1");
    expect(changed.err).toBe("coordination-kit: already-closed\n");
  });

  it("rejects cancellation approval on Claude questions even with --depends-on", async () => {
    const { layout, tech } = setup();
    const opened = await tech(
      "question",
      "open",
      "q-depends",
      "--title",
      "Depends?",
      "--depends-on",
      `${GAME}:ag-0001`,
    );
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      question: { codex: { dependsOn: [{ id: "ag-0001", repository: GAME }], thread: TECH } },
    });
    await tech("question", "open", "q-plain", "--title", "Plain?");
    const refused = await Promise.all(
      ["q-depends", "q-plain"].map((id) =>
        tech("question", "cancel", id, "--reason", "x", "--approval", "r"),
      ),
    );
    expect(refused.map(({ err }) => err)).toEqual([
      "coordination-kit: legacy-question-required\n",
      "coordination-kit: legacy-question-required\n",
    ]);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    expect(dependentQuestions(store, { id: "ag-0001", repository: GAME })).toEqual(["q-depends"]);
    store.close();
  });

  it("appends the decision line to the work file on main, unstaged, and lists the decision", async () => {
    const { base, reader, tech } = setup();
    const repo = gameRepository(base);
    await tech("question", "open", "q-palette", "--title", "Palette?");
    await tech("question", "open", "q-palette-2", "--title", "Palette again?");
    const answered = await tech(
      "question",
      "answer",
      "q-palette",
      "--work",
      "ag-0001",
      "--text",
      "Use the warm palette.",
    );
    expect(answered.code, answered.err).toBe(EXIT_OK);
    const path = join(repo, "docs", "work", "ag-0001.md");
    expect(answered.json).toMatchObject({
      decision: { by: "user", id: "ag-0001/D1", question: "q-palette", role: TECH_ROLE },
      question: { state: "answered" },
      workFile: { path, written: true },
    });
    const at = (answered.json!.decision as { at: string }).at.slice(0, 10);
    const second = await tech(
      "question",
      "answer",
      "q-palette-2",
      "--work",
      "ag-0001",
      "--text",
      "Use the cool palette.",
      "--supersedes",
      "D1",
    );
    expect(second.code, second.err).toBe(EXIT_OK);
    expect(readFileSync(path, "utf8")).toBe(
      WORK_FILE.replace(
        "None yet.",
        [
          `- D1 (user, ${at}; answers q-palette): Use the warm palette.`,
          `- D2 (user, ${at}; answers q-palette-2; supersedes D1): Use the cool palette.`,
        ].join("\n"),
      ),
    );
    expect(git(repo, "status", "--porcelain")).toBe("M docs/work/ag-0001.md");
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(git(repo, "rev-list", "--count", "HEAD")).toBe("1");
    expect(
      readFileSync(join(repo, ".worktrees", "tech", "docs", "work", "ag-0001.md"), "utf8"),
    ).toBe(WORK_FILE);
    const repeated = await tech(
      "question",
      "answer",
      "q-palette",
      "--work",
      "ag-0001",
      "--text",
      "Use the warm palette.",
    );
    expect(repeated.json).toMatchObject({ duplicate: true, workFile: { written: false } });
    const decisions = await reader("decision", "list", "--work", "ag-0001");
    expect(decisions.json).toMatchObject({
      decisions: [
        { id: "ag-0001/D1", supersedes: null },
        { id: "ag-0001/D2", supersedes: "ag-0001/D1" },
      ],
      schema: 1,
    });
    expect((await reader("decision", "list", "--role", "game-coordinator")).json).toEqual({
      decisions: [],
      schema: 1,
    });
  });

  it("defaults answer work only from the exact owned question or its recorded answer", async () => {
    const { base, coordinator, reader, tech } = setup();
    gameRepository(base);
    await tech("question", "open", "q-linked", "--title", "Palette?", "--work", "ag-0001");
    await tech("question", "open", "q-unlinked", "--title", "Font?");
    const linked = ["question", "answer", "q-linked", "--text", "Warm."];
    const unlinked = ["question", "answer", "q-unlinked", "--text", "Keep it."];
    expect(await coordinator(...linked)).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("not-owner"),
    });
    expect(await tech(...linked, "--work", "ag-0002")).toMatchObject({
      code: EXIT_INVALID,
      err: expect.stringContaining("work-mismatch"),
    });
    expect(await tech(...unlinked, "--supersedes", "D1")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("Supply --work."),
    });
    expect(await tech(...unlinked)).toMatchObject({
      code: EXIT_OK,
      json: {
        decision: null,
        duplicate: false,
        question: { answer: { work: null }, state: "answered" },
        workFile: { path: null, reason: "question-work-required", status: "pending" },
      },
    });
    expect((await reader("question", "list", "--state", "pending")).json).toMatchObject({
      questions: [{ id: "q-linked" }],
    });
    expect(await tech(...linked)).toMatchObject({
      code: EXIT_OK,
      json: {
        decision: { id: "ag-0001/D1" },
        duplicate: false,
        question: { answer: { work: "ag-0001" } },
      },
    });
    expect(await tech(...unlinked, "--work", "ag-0001")).toMatchObject({
      code: EXIT_OK,
      json: {
        decision: { id: "ag-0001/D2" },
        duplicate: true,
        question: { answer: { work: "ag-0001" }, work: null },
      },
    });
    expect(await tech(...unlinked)).toMatchObject({
      code: EXIT_OK,
      json: { decision: { id: "ag-0001/D2" }, duplicate: true },
    });
  });

  it("closes an answer without work, wakes its owner and projects once project supplies work", async () => {
    const { base, coordinator, layout, tech } = setup();
    const repo = gameRepository(base);
    const path = join(repo, "docs", "work", "ag-0001.md");
    await tech("question", "open", "q-free", "--title", "Palette?");
    expect(
      (await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Queued work.")).json,
    ).toMatchObject({ wake: { status: "guarded" } });
    expect(existsSync(wakeFilePath(layout, TECH_ROLE))).toBe(false);
    const answer = ["question", "answer", "q-free", "--text", "Use the warm palette."];
    const answered = await tech(...answer);
    expect(answered.code, answered.err).toBe(EXIT_OK);
    expect(answered.json).toMatchObject({
      decision: null,
      question: { answer: { work: null }, state: "answered" },
      wake: { status: "accepted" },
      workFile: { path: null, reason: "question-work-required", written: false },
    });
    expect(existsSync(wakeFilePath(layout, TECH_ROLE))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(WORK_FILE);

    const project = (...rest: string[]) => tech("question", "project", "q-free", ...rest);
    expect(await project()).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: question-work-required\n",
    });
    expect(await project("--work", "ag-0001")).toMatchObject({
      code: EXIT_OK,
      json: {
        decision: { id: "ag-0001/D1", question: "q-free" },
        question: { answer: { work: "ag-0001" }, work: null },
        workFile: { path, status: "applied", written: true },
      },
    });
    const written = readFileSync(path, "utf8");
    expect(written).toMatch(/- D1 \(user, .*; answers q-free\): Use the warm palette\./);
    expect(await project("--work", "ag-0001")).toMatchObject({
      code: EXIT_OK,
      json: { decision: { id: "ag-0001/D1" }, workFile: { written: false } },
    });
    expect(await project("--work", "ag-0002")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: work-mismatch\n",
    });
    expect(await tech(...answer)).toMatchObject({
      code: EXIT_OK,
      json: { decision: { id: "ag-0001/D1" }, duplicate: true },
    });
    expect(readFileSync(path, "utf8")).toBe(written);
  });

  it("says a refused answer leaves its question pending and withholding wakes", async () => {
    const { tech } = setup();
    await tech("question", "open", "q-held", "--title", "Palette?");
    const hint = pendingHint("q-held");
    const answer = (...rest: string[]) => tech("question", "answer", "q-held", ...rest);
    expect(await answer("--text", "See /home/fixture/notes.")).toMatchObject({
      code: EXIT_INVALID,
      err: `coordination-kit: text-not-public\n${hint}`,
    });
    for (const refused of await Promise.all([answer(), answer("--text", "")])) {
      expect(refused.code).toBe(EXIT_USAGE);
      expect(refused.err).toContain("invalid_store_options (question answer)");
      expect(refused.err.endsWith(hint)).toBe(true);
    }
    expect((await answer("--text", "Warm.")).code).toBe(EXIT_OK);
    expect(await answer("--text", "Cool.")).toMatchObject({
      code: EXIT_INVALID,
      err: "coordination-kit: already-closed\n",
    });
  });

  it("persists an exact answer without a role worktree, then projects in receipt order", async () => {
    const { base, coordinator, reader, tech } = setup();
    await tech("question", "open", "q-a", "--title", "Palette?", "--work", "ag-0001");
    await tech("question", "open", "q-b", "--title", "Font?", "--work", "ag-0001");
    const answer = (id: string, text: string) =>
      tech("question", "answer", id, "--work", "ag-0001", "--text", text);
    expect((await answer("q-a", "See /home/fixture/notes.")).err).toContain("text-not-public");
    expect(
      (await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Queued work.")).json,
    ).toMatchObject({ wake: { status: "guarded" } });
    const recorded = await answer("q-a", "Use the warm palette.");
    expect(recorded.code, recorded.err).toBe(EXIT_OK);
    expect(recorded.json).toMatchObject({
      decision: null,
      question: {
        answer: {
          projection: { reason: "worktree-unavailable", status: "failed" },
          text: "Use the warm palette.",
          work: "ag-0001",
        },
        state: "answered",
      },
      wake: {
        inboxPending: { command: "msg inbox --include-body", count: 1 },
        status: "guarded",
      },
      workFile: { path: null, written: false },
    });
    expect((await reader("question", "list", "--state", "pending")).json).toMatchObject({
      questions: [{ id: "q-b" }],
    });
    expect((await reader("question", "list", "--state", "answered")).json).toMatchObject({
      questions: [{ answer: { text: "Use the warm palette." }, id: "q-a" }],
    });
    expect((await answer("q-a", "Change the answer.")).err).toContain("already-closed");
    expect((await coordinator("question", "project", "q-a")).err).toContain("not-owner");

    const repo = gameRepository(base);
    const path = join(repo, "docs", "work", "ag-0001.md");
    writeFileSync(
      path,
      WORK_FILE.replace("None yet.", "- D1 (user, 2026-11-18): Existing choice."),
    );
    const later = await answer("q-b", "Keep the current font.");
    expect(later.json).toMatchObject({
      decision: null,
      question: { state: "answered" },
      workFile: { reason: "decision-predecessor-pending", status: "failed" },
    });
    expect((await coordinator("store", "rebuild")).code).toBe(EXIT_OK);
    const repaired = await tech("question", "project", "q-a");
    expect(repaired.json).toMatchObject({
      decision: { id: "ag-0001/D2", question: "q-a" },
      duplicate: true,
      workFile: { path, status: "applied", written: true },
    });
    expect((await answer("q-b", "Keep the current font.")).json).toMatchObject({
      decision: { id: "ag-0001/D3", question: "q-b" },
      duplicate: true,
      workFile: { status: "applied", written: true },
    });
    expect(readFileSync(path, "utf8")).toMatch(
      /- D1 .*Existing choice.\n- D2 .*Use the warm palette.\n- D3 .*Keep the current font./,
    );
  });

  it("keeps one exact receipt out of Markdown and resumes numbering after nine decisions", async () => {
    const { base, coordinator, reader, tech } = setup();
    const path = join(gameRepository(base), "docs", "work", "ag-0001.md");
    const record = async (id: string, text: string) => {
      await tech("question", "open", id, "--title", "Which shade?", "--work", "ag-0001");
      return tech("question", "answer", id, "--text", text);
    };
    for (let n = 1; n <= 9; n++) {
      // Each receipt must be numbered before the next one.
      // eslint-disable-next-line no-await-in-loop
      expect((await record(`q-shade-${n}`, `Shade ${n}.`)).json).toMatchObject({
        decision: { id: `ag-0001/D${n}` },
      });
    }
    const prior = readFileSync(path, "utf8");
    const decisions = async () => (await reader("decision", "list")).json?.decisions;
    const numbered = await decisions();
    const id = "q-swatch";
    const exact = "  Keep the café swatch.  ";
    renameSync(path, `${path}.away`);
    const receipt = await record(id, exact);
    expect(receipt.json).toMatchObject({ decision: null, question: { answer: { text: exact } } });
    renameSync(`${path}.away`, path);
    expect((await record("q-border", "Use teal.")).json).toMatchObject({
      workFile: { reason: "decision-predecessor-pending" },
    });
    const project = (...args: string[]) => reader("question", "project", id, ...args);
    const kept = await project("--store-only", "--work", "ag-0001");
    expect(kept.json).toMatchObject({
      decision: null,
      duplicate: false,
      question: { answer: { text: exact, work: "ag-0001" }, state: "answered" },
      workFile: { path: null, status: "store-only", written: false },
    });
    expect(await decisions()).toEqual(numbered);
    expect(readFileSync(path, "utf8")).toBe(prior);
    expect((await coordinator("store", "rebuild")).code).toBe(EXIT_OK);
    const later = await tech("question", "project", "q-border");
    expect(later.json).toMatchObject({
      decision: { id: "ag-0001/D10" },
      workFile: { written: true },
    });
    for (const retry of [
      await project("--store-only"),
      await project(),
      await tech("question", "answer", id, "--text", exact),
    ]) {
      expect(retry.json).toMatchObject({ ...kept.json, duplicate: true });
    }
    expect((await tech("question", "answer", id, "--text", "Different.")).err).toContain(
      "already-closed",
    );
    expect((await tech("question", "project", "q-border")).json).toMatchObject({
      decision: { id: "ag-0001/D10" },
      workFile: { written: false },
    });
    const result = readFileSync(path, "utf8");
    expect(result).toMatch(/- D10 .*answers q-border.*Use teal\./);
    expect(result.replace(/- D10 .*\n/, "")).toBe(prior);
    expect(await decisions()).toHaveLength(10);
  });

  it("requires an owned, linked, unnumbered receipt and validates optional work before disposition", async () => {
    const { base, coordinator, reader, tech } = setup();
    const keep = (...args: string[]) => reader("question", "project", "--store-only", ...args);
    expect((await keep()).code).toBe(EXIT_USAGE);
    expect((await keep("q-test", "--work", "")).code).toBe(EXIT_USAGE);
    expect((await keep("q-test")).err).toContain("missing");
    await tech("question", "open", "q-test", "--title", "Colour?");
    expect((await keep("q-test", "--work", "bad")).err).toContain("invalid-work");
    expect((await keep("q-test")).err).toContain("question-unanswered");
    await tech("question", "answer", "q-test", "--text", "Green.");
    expect((await keep("q-test", "--work", "ag-0001")).err).toContain("question-work-required");
    await tech("question", "project", "q-test", "--work", "ag-0002");
    expect((await keep("q-test", "--work", "ag-0001")).err).toContain("work-mismatch");
    expect((await coordinator("question", "project", "q-test", "--store-only")).err).toContain(
      "not-owner",
    );
    expect((await keep("q-test")).json).toMatchObject({ duplicate: false });
    gameRepository(base);
    await tech("question", "open", "q-other", "--title", "Font?", "--work", "ag-0001");
    await tech("question", "answer", "q-other", "--text", "Sans.");
    expect((await keep("q-other")).err).toContain("question-already-numbered");
  });

  it("restores a missing writeback and refuses to overwrite a different line with the same number", async () => {
    const { base, tech } = setup();
    const repo = gameRepository(base);
    const path = join(repo, "docs", "work", "ag-0001.md");
    await tech("question", "open", "q-a", "--title", "Palette?", "--work", "ag-0001");
    const recorded = await tech("question", "answer", "q-a", "--work", "ag-0001", "--text", "Yes.");
    expect(recorded.json).toMatchObject({ workFile: { status: "applied" } });
    const written = readFileSync(path, "utf8");
    writeFileSync(path, WORK_FILE);
    const project = () => tech("question", "project", "q-a");
    expect((await project()).json).toMatchObject({
      workFile: { status: "applied", written: true },
    });
    expect(readFileSync(path, "utf8")).toBe(written);

    const changed = written.replace("Yes.", "Different decision.");
    writeFileSync(path, changed);
    expect((await project()).json).toMatchObject({
      decision: { id: "ag-0001/D1", text: "Yes." },
      workFile: { reason: "decision-line-conflict", status: "failed", written: false },
    });
    expect(readFileSync(path, "utf8")).toBe(changed);
  });

  it("reports a missing work file or an unavailable main checkout without losing the answer", async () => {
    const { base, tech } = setup();
    const repo = gameRepository(base);
    await tech("question", "open", "q-a", "--title", "Palette?");
    const result = await tech("question", "answer", "q-a", "--work", "ag-0002", "--text", "Yes.");
    expect(result.json).toMatchObject({
      workFile: { reason: "work-file-missing", status: "failed" },
    });
    git(repo, "checkout", "-q", "-b", "other");
    expect((await tech("question", "project", "q-a")).json).toMatchObject({
      question: { state: "answered" },
      workFile: { reason: "main-checkout-not-main", status: "failed" },
    });
  });
});

describe("hold commands", () => {
  it.each(["set", "policy-set"])("requires exactly one target for hold %s", async (verb) => {
    const { tech } = setup();
    const args = verb === "set" ? ["h-one"] : ["policy-one", "--approval", "request-1"];
    const invalid = [
      [],
      ["--app", GAME, "--role", TECH_ROLE],
      ["--work", "ag-0001", "--app", GAME],
      ["--role", TECH_ROLE, "--role", ART_ROLE],
    ];
    const results = await Promise.all(
      invalid.map((selectors) => tech("hold", verb, ...args, "--reason", "Pause", ...selectors)),
    );
    for (const result of results) {
      expect(result.code).toBe(EXIT_USAGE);
    }
    expect((await tech("hold", "list")).json).toMatchObject({ holds: [] });
  });

  it("separates hold owner attribution from the selected target", async () => {
    const { reader } = setup();
    const set = (id: string, ...flags: string[]) =>
      reader("hold", "set", id, "--owner", TECH_ROLE, "--reason", "Pause", ...flags);
    expect((await set("h-role", "--role", TECH_ROLE)).code).toBe(EXIT_USAGE);
    expect((await set("h-app", "--app", GAME)).json).toMatchObject({
      hold: { role: TECH_ROLE, scope: `app:${GAME}` },
    });
    expect((await set("h-work", "--work", "ag-0001")).json).toMatchObject({
      hold: { role: TECH_ROLE, scope: "work:ag-0001" },
    });
    expect((await set("h-invalid", "--work", `${GAME}:ag-0001`)).err).toContain("invalid-scope");
    const policy = await reader(
      "hold",
      "policy-set",
      "policy-art",
      "--owner",
      TECH_ROLE,
      "--role",
      ART_ROLE,
      "--reason",
      "Pause",
      "--approval",
      "request-1",
    );
    expect(policy.json).toMatchObject({
      hold: { policy: { issuer: TECH_ROLE, target: { kind: "role", role: ART_ROLE } } },
    });
  });

  it("checks native and worker role targets before writing and preserves attribution", async () => {
    const { layout, reader, tech } = setup();
    const args = ["hold", "set", "h-native", "--reason", "Pause", "--role"];
    expect((await reader(...args, ART_ROLE, "--native-id", TECH)).err).toContain("not-owner");
    expect((await tech(...args, ART_ROLE, "--worker", "builder")).err).toContain("not-owner");
    expect((await reader("hold", "list")).json).toMatchObject({ holds: [] });
    expect((await reader(...args, TECH_ROLE, "--native-id", TECH)).code).toBe(EXIT_OK);
    const worker = await tech(
      "hold",
      "set",
      "h-worker",
      "--role",
      TECH_ROLE,
      "--worker",
      "builder",
      "--reason",
      "Pause",
    );
    expect(worker.code, worker.err).toBe(EXIT_OK);
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const actor = { nativeId: TECH, role: TECH_ROLE };
      expect(store.event("hold.set:h-native")?.actor).toEqual(actor);
      expect(store.event("hold.set:h-worker")?.actor).toEqual({ ...actor, worker: "builder" });
    } finally {
      store.close();
    }
  });

  it("matches a selected public role to the native stored role before the write fence", async () => {
    const { layout, root } = setup();
    const generation = {
      layout,
      identity: { storedRole: (role: string) => (role === "public-tech" ? TECH_ROLE : ART_ROLE) },
      readRegistry: () => readRegistry(layout),
      writable: false,
    } as StoreGeneration;
    let error = "";
    const io = generationIo(
      {
        cwd: root,
        env: { CLAUDE_CODE_SESSION_ID: TECH },
        out: () => {},
        err: (message) => {
          error = message;
        },
      },
      generation,
    );
    const run = (role: string) =>
      holdSet(io, root, ["h-selected", "--role", role, "--reason", "Pause"]);
    await run("public-art");
    expect(error).toContain("not-owner");
    await run("public-tech");
    expect(error).toContain("cutover-command-unsupported");
  });

  it("applies a policy to one app and wakes only its exact configured members on release", async () => {
    const operatorRole = "workspace-operator";
    const memberRole = "release-engineer";
    const decoyRole = "alpha/decoy";
    const { base, root } = makeFixture();
    writeFileSync(
      join(root, "coordination-kit.json"),
      JSON.stringify({
        apps: {
          alpha: { name: "Alpha", path: "../archies-dog-walks", roles: [memberRole] },
          beta: { name: "Beta", path: "../chibis-way-home", roles: [decoyRole] },
        },
        kits: {},
        schema: 1,
        sharedRoles: [operatorRole],
        timezone: "UTC",
        wakeMinutes: [],
      }),
    );
    const layout = loadLayout(root);
    createRegistry(TEST_CLOCK, layout, {
      harness: "claude",
      host: { nativeProjectId: "project-1", root: "." },
      operations: {},
      roles: {
        [decoyRole]: { conversations: { claude: OTHER }, ownership: "active", worktree: "." },
        [memberRole]: { conversations: { claude: TECH }, ownership: "active", worktree: "." },
        [operatorRole]: {
          conversations: { claude: COORDINATOR },
          ownership: "active",
          worktree: ".",
        },
      },
      schema: 1,
      transfers: [],
    });
    const operator = cli(root, base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const member = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    const reader = cli(root, base, {});
    const held = await operator(
      "hold",
      "policy-set",
      "policy-alpha",
      "--app",
      "alpha",
      "--reason",
      "User paused the app.",
      "--approval",
      "request-1",
    );
    expect(held.code, held.err).toBe(EXIT_OK);
    expect(held.json).toMatchObject({
      hold: { policy: { issuer: operatorRole, target: { app: "alpha", kind: "app" } } },
    });
    expect((await reader("hold", "list", "--role", memberRole)).json).toMatchObject({
      holds: [{ id: "policy-alpha" }],
    });
    expect((await reader("hold", "list", "--role", decoyRole)).json).toMatchObject({ holds: [] });
    const sent = await operator("msg", "send", "--to", memberRole, "--body", "Queued work.");
    expect(sent.json).toMatchObject({
      wake: { status: "guarded" },
    });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const blocker = store.index.rows("message_wakes")[0]?.blocker;
      expect(JSON.parse(String(blocker))).toMatchObject({
        id: "policy-alpha",
        owner: operatorRole,
      });
    } finally {
      store.close();
    }
    expect((await member("session", "start")).json).toMatchObject({ counts: { holds: 1 } });
    const released = await member(
      "hold",
      "policy-release",
      "policy-alpha",
      "--approval",
      "request-2",
    );
    expect(released.json).toMatchObject({
      hold: { state: "released" },
      wakes: [{ role: memberRole, status: "accepted" }],
    });
  });

  it("fences set and release to the owner and lists holds", async () => {
    const { coordinator, reader, stranger, tech } = setup();
    expect((await stranger("hold", "set", "h-1", "--app", GAME, "--reason", "Paused")).err).toBe(
      "coordination-kit: role-required\n",
    );
    const set = await reader("hold", "set", "h-1", "--role", TECH_ROLE, "--reason", "Paused");
    expect(set.json).toMatchObject({
      hold: { id: "h-1", role: TECH_ROLE, scope: "role", state: "active" },
    });
    expect((await coordinator("hold", "release", "h-1")).err).toBe("coordination-kit: not-owner\n");
    expect((await reader("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [{ id: "h-1" }],
    });
    expect((await tech("hold", "release", "h-1")).json).toMatchObject({
      hold: { state: "released" },
    });
    expect((await reader("hold", "list", "--state", "active")).json).toEqual({
      holds: [],
      schema: 1,
    });
  });

  it("records explicit operator policy holds and releases only the exact policy ID", async () => {
    const { coordinator, reader, tech } = setup();
    const args = [
      "hold",
      "policy-set",
      "policy-current",
      "--role",
      TECH_ROLE,
      "--reason",
      "User paused Tech.",
      "--approval",
      "request-1",
    ];
    const release = ["hold", "policy-release", "policy-current", "--approval", "request-2"];
    expect((await coordinator(...args.with(args.indexOf("--role") + 1, "unknown"))).err).toContain(
      "policy-role-unregistered",
    );
    expect((await reader(...args)).json).toMatchObject({
      duplicate: false,
      hold: {
        policy: {
          approval: "request-1",
          issuer: null,
          target: {
            kind: "role",
            role: TECH_ROLE,
          },
        },
        role: TECH_ROLE,
        source: "user-policy",
      },
    });
    expect((await coordinator(...args)).json).toMatchObject({ duplicate: true });
    expect(
      (await reader("hold", "list", "--role", TECH_ROLE, "--state", "active")).json,
    ).toMatchObject({ holds: [{ id: "policy-current" }] });
    expect((await tech("session", "start")).json).toMatchObject({ counts: { holds: 1 } });
    const sent = await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Independent work.");
    expect(sent.json).toMatchObject({ wake: { status: "guarded" } });
    const id = (sent.json?.message as { id: string }).id;
    expect((await reader("store", "rebuild")).code).toBe(EXIT_OK);
    expect((await reader("msg", "status", id)).json).toMatchObject({
      wake: { blocker: { id: "policy-current", kind: "policy-hold", owner: null } },
    });
    expect((await tech("hold", "release", "policy-current")).err).toContain("missing");

    await tech("hold", "set", "independent", "--role", TECH_ROLE, "--reason", "Other hold.");
    await tech("question", "open", "q-independent", "--title", "Keep waiting?");
    expect((await reader(...release)).json).toMatchObject({
      duplicate: false,
      hold: { policy: { releaseApproval: "request-2" }, state: "released" },
      wakes: [{ role: TECH_ROLE, status: "guarded" }],
    });
    expect((await coordinator(...release)).json).toMatchObject({ duplicate: true });
    expect((await coordinator(...release.slice(0, -1), "request-3")).err).toContain("id-conflict");
    expect((await reader("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [{ id: "independent" }],
    });
    expect((await reader("question", "list", "--state", "pending")).json).toMatchObject({
      questions: [{ id: "q-independent" }],
    });
  });

  it("validates registered policy scopes and distinguishes app wakes from exact work", async () => {
    const { coordinator, reader } = setup();
    const set = (id: string, flag: string, value: string) =>
      coordinator(
        "hold",
        "policy-set",
        id,
        flag,
        value,
        "--reason",
        "User paused.",
        "--approval",
        "request-1",
      );
    expect((await set("policy-invalid", "--work", "ag-0001")).err).toContain(
      "invalid-policy-scope",
    );
    expect((await set("policy-invalid", "--app", "missing")).err).toContain(
      "policy-app-unregistered",
    );
    expect((await set("policy-invalid", "--work", "missing:ag-0001")).err).toContain(
      "policy-repository-unregistered",
    );
    expect((await set("policy-work", "--work", `${GAME}:ag-0001`)).json).toMatchObject({
      hold: { policy: { target: { id: "ag-0001", kind: "work", repository: GAME } } },
    });
    expect(
      (await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Role inbox.")).json,
    ).toMatchObject({ wake: { status: "accepted" } });
    expect((await set("policy-app", "--app", GAME)).json).toMatchObject({
      hold: { policy: { target: { app: GAME, kind: "app" } } },
    });
    expect((await reader("hold", "list", "--role", ART_ROLE)).json).toMatchObject({
      holds: [{ id: "policy-app" }],
    });
    expect(
      (await coordinator("hold", "policy-release", "policy-work", "--approval", "r2")).json,
    ).toMatchObject({ wakes: [] });
  });

  it("withholds a wake while the hold is active and wakes the owner on release", async () => {
    const { coordinator, tech } = setup();
    await tech("hold", "set", "h-1", "--role", TECH_ROLE, "--reason", "Paused");
    const sent = await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Hello.");
    expect(sent.json).toMatchObject({ wake: { status: "guarded" } });
    const released = await tech("hold", "release", "h-1");
    expect(released.json).toMatchObject({ wake: { status: "accepted" } });
  });
});

describe("msg history bodies", () => {
  it("shows all selected bodies to bound and unbound callers", async () => {
    const { art, coordinator, reader, tech } = setup();
    const sent = await tech("msg", "send", "--to", "game-coordinator", "--body", "Private body.");
    expect(sent.code, sent.err).toBe(EXIT_OK);
    const toArt = await coordinator("msg", "send", "--to", ART_ROLE, "--body", "Art body.");
    expect(toArt.code, toArt.err).toBe(EXIT_OK);
    const bodies = async (run: typeof tech, ...extra: string[]) => {
      const result = await run("msg", "history", ...extra);
      expect(result.code, result.err).toBe(EXIT_OK);
      return (result.json!.events as { kind: string; detail: { body?: string } }[])
        .filter((event) => event.kind === "msg.sent")
        .map((event) => event.detail.body ?? null);
    };
    expect(await bodies(reader)).toEqual([null, null]);
    expect(await bodies(tech)).toEqual([null, null]);
    expect(await bodies(tech, "--include-body")).toEqual(["Private body.", "Art body."]);
    expect(await bodies(art, "--include-body")).toEqual(["Private body.", "Art body."]);
    expect(await bodies(coordinator, "--include-body")).toEqual(["Private body.", "Art body."]);
    expect(await bodies(reader, "--include-body")).toEqual(["Private body.", "Art body."]);
    expect((await reader("msg", "history", "--native-id", TECH)).code).toBe(2);
  });
});
