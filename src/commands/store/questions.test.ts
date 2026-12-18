import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { wakeFilePath } from "../../adapters/claude/wakeFile.ts";
import { main } from "../../cli.ts";
import { OPERATOR } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { TEST_CLOCK, TEST_CONTEXT } from "../../core/testFixtures.ts";
import { updateRegistry } from "../../registry/index.ts";
import { Store } from "../../store/db.ts";
import { dependentQuestions } from "../../store/decisions/codexQuestions.ts";
import { holdGuard } from "../../store/decisions/questions.ts";
import { ART, COORDINATOR, GAME, storeFixture, TECH } from "../../store/testStore.ts";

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
    `${role} until it is answered or cancelled.\n`
  );
}

/** A refusal line of `question answer` on a question that stays pending. */
function pendingRefusal(error: string, id: string, role = TECH_ROLE): string {
  return `${JSON.stringify({ error, pending: { question: id, wakeGuard: role } })}\n`;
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
  it("opens a question as the session's role and lets the operator answer it", async () => {
    const { art, reader, root } = setup();
    const layout = loadLayout(root);
    const id = "q-workspace";
    const open = [
      "question",
      "open",
      id,
      "--title",
      "Choose?",
      "--option",
      "Proceed",
      "--option",
      "Pause",
      "--depends-on",
      `${GAME}:ag-0001`,
    ];
    expect(await reader(...open)).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"session-required"}\n',
    });
    expect((await reader(...open, "--role", ART_ROLE)).code).toBe(EXIT_USAGE);
    const opened = await art(...open);
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      question: {
        codex: { thread: ART },
        dependsOn: [{ id: "ag-0001", repository: GAME }],
        role: ART_ROLE,
        state: "pending",
      },
    });
    expect(opened.json).not.toHaveProperty("question.codex.dependsOn");
    const pending = Store.readLayout(TEST_CONTEXT, layout)!;
    try {
      expect(dependentQuestions(pending, { id: "ag-0001", repository: GAME })).toEqual([id]);
    } finally {
      pending.close();
    }
    expect((await reader("question", "answer", id, "--text", "Proceed")).json).toMatchObject({
      question: { role: ART_ROLE, state: "answered" },
    });
    const store = Store.readLayout(TEST_CONTEXT, layout)!;
    try {
      expect(store.eventByKey(`question.opened:${id}`)?.actor).toEqual({
        nativeId: ART,
        role: ART_ROLE,
      });
      expect(store.eventByKey(`question.answer-recorded:${id}`)?.actor).toEqual({
        nativeId: null,
        role: OPERATOR,
      });
    } finally {
      store.close();
    }
  });

  it("fences open, answer and cancel to the owning role's binding", async () => {
    const { coordinator, reader, stranger, tech } = setup();
    expect((await reader("question", "open", "--title", "Ship it?")).err).toContain(
      "session-required",
    );
    expect((await stranger("question", "open", "--title", "Ship it?")).err).toContain(
      "caller-unbound",
    );
    const opened = await tech(
      "question",
      "open",
      "--title",
      "Ship it?",
      "--work",
      `${GAME}:ag-0001`,
    );
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      duplicate: false,
      question: { id: "q-archies-dog-walks-tech-1", role: TECH_ROLE, state: "pending" },
      schema: 1,
    });
    const id = "q-archies-dog-walks-tech-1";
    const refusals = await Promise.all([
      coordinator("question", "answer", id, "--work", `${GAME}:ag-0001`, "--text", "Yes."),
      coordinator("question", "cancel", id, "--reason", "Not needed"),
    ]);
    expect(
      await coordinator("question", "answer", id, "--work", `${GAME}:ag-0001`, "--text", "Yes."),
    ).toEqual(refusals[0]);
    expect(refusals.map(({ code }) => code)).toEqual([EXIT_REFUSED, EXIT_REFUSED]);
    expect(refusals.map(({ err }) => err)).toEqual([
      pendingRefusal("not-owner", id),
      '{"error":"not-owner"}\n',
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
        codex: { native: null, thread: ART },
        dependsOn: [{ id: "ag-0001", repository: GAME }],
        options: [
          { description: "High saturation", label: "Warm" },
          { description: "Low saturation", label: "Cool" },
        ],
        title,
      },
    });
    await coordinator("msg", "send", "--to", ART_ROLE, "--body", "Independent work.");
    expect((await art("role", "join")).json).toMatchObject({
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
    expect(refused.err).toBe(pendingRefusal("invalid-by", id));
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

  it("lets the owner answer or cancel Codex questions after moving", async () => {
    const { art, base, coordinator, layout, root } = setup();
    const open = (id: string) =>
      art("question", "open", id, "--title", `${id}?`, "--depends-on", `${GAME}:ag-0001`);
    const opened = await Promise.all(["q-answer", "q-cancel"].map(open));
    expect(opened.map(({ code }) => code)).toEqual([EXIT_OK, EXIT_OK]);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.roles[ART_ROLE] = {
        ...draft.roles[ART_ROLE]!,
        conversations: { claude: ROTATED, codex: ART },
        harness: "claude",
      };
    });
    const moved = cli(root, base, { CLAUDE_CODE_SESSION_ID: ROTATED, PATH: process.env.PATH });
    const verbs: readonly (readonly string[])[] = [
      ["answer", "q-answer", "--work", `${GAME}:ag-0001`, "--text", "Yes."],
      ["cancel", "q-cancel", "--reason", "Not needed."],
    ];
    const refused = await Promise.all(verbs.map((verb) => coordinator("question", ...verb)));
    expect(refused.map(({ err }) => err)).toEqual([
      pendingRefusal("not-owner", "q-answer", ART_ROLE),
      '{"error":"not-owner"}\n',
    ]);
    const results = await Promise.all(verbs.map((verb) => moved("question", ...verb)));
    expect(results.map(({ code, err }) => [code, err])).toEqual(verbs.map(() => [EXIT_OK, ""]));
    expect(results.map(({ json }) => (json!.question as { state: string }).state)).toEqual([
      "answered",
      "cancelled",
    ]);
    expect((await moved("question", ...verbs[1]!)).json).toMatchObject({ duplicate: true });
    const changed = await moved("question", "cancel", "q-cancel", "--reason", "Other.");
    expect(changed.err).toBe('{"error":"already-closed"}\n');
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
      `${GAME}:ag-0001`,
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
      `${GAME}:ag-0001`,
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
      `${GAME}:ag-0001`,
      "--text",
      "Use the warm palette.",
    );
    expect(repeated.json).toMatchObject({ duplicate: true, workFile: { written: false } });
    expect((await reader("question", "list", TECH_ROLE)).json).toMatchObject({
      questions: [
        { decision: "ag-0001/D1", id: "q-palette" },
        { decision: "ag-0001/D2", id: "q-palette-2" },
      ],
      schema: 1,
    });
    expect((await reader("question", "list", "game-coordinator")).json).toEqual({
      questions: [],
      schema: 1,
    });
  });

  it("defaults answer work only from the exact owned question or its recorded answer", async () => {
    const { base, coordinator, reader, tech } = setup();
    gameRepository(base);
    await tech("question", "open", "q-linked", "--title", "Palette?", "--work", `${GAME}:ag-0001`);
    await tech("question", "open", "q-unlinked", "--title", "Font?");
    const linked = ["question", "answer", "q-linked", "--text", "Warm."];
    const unlinked = ["question", "answer", "q-unlinked", "--text", "Keep it."];
    expect(await coordinator(...linked)).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("not-owner"),
    });
    expect(await tech(...linked, "--work", `${GAME}:ag-0002`)).toMatchObject({
      code: EXIT_REFUSED,
      err: expect.stringContaining("work-mismatch"),
    });
    expect(await tech(...unlinked, "--supersedes", "D1")).toMatchObject({
      code: EXIT_USAGE,
      err: expect.stringContaining("--supersedes needs --work"),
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
    expect(await tech(...unlinked, "--work", `${GAME}:ag-0001`)).toMatchObject({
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

  it("closes an answer without work, wakes its owner and projects once a repeat supplies work", async () => {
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

    const project = (...rest: string[]) => tech("question", "answer", "q-free", ...rest);
    expect(await project()).toMatchObject({
      code: EXIT_OK,
      json: {
        decision: null,
        duplicate: true,
        workFile: { reason: "question-work-required", status: "pending", written: false },
      },
    });
    for (const option of ["--by", "--supersedes"]) {
      // eslint-disable-next-line no-await-in-loop
      expect((await project(option, "x")).code, option).toBe(EXIT_USAGE);
    }
    expect(await project("--work", `${GAME}:ag-0001`)).toMatchObject({
      code: EXIT_OK,
      json: {
        decision: { id: "ag-0001/D1", question: "q-free" },
        question: { answer: { work: "ag-0001" }, work: null },
        workFile: { path, status: "applied", written: true },
      },
    });
    const written = readFileSync(path, "utf8");
    expect(written).toMatch(/- D1 \(user, .*; answers q-free\): Use the warm palette\./);
    expect(await project("--work", `${GAME}:ag-0001`)).toMatchObject({
      code: EXIT_OK,
      json: { decision: { id: "ag-0001/D1" }, workFile: { written: false } },
    });
    expect(await project("--work", `${GAME}:ag-0002`)).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"work-mismatch"}\n',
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
      code: EXIT_REFUSED,
      err: pendingRefusal("text-not-public", "q-held"),
    });
    const refused = await answer("--text", "");
    expect(refused.code).toBe(EXIT_USAGE);
    expect(refused.err).toMatch(/\nHint: run coordination-kit question answer --help\n$/);
    expect(refused.err).not.toContain(hint);
    // Without --text the question must already be answered.
    expect(await answer()).toMatchObject({
      code: EXIT_REFUSED,
      err: pendingRefusal("question-unanswered", "q-held"),
    });
    expect((await answer("--text", "Warm.")).code).toBe(EXIT_OK);
    expect(await answer("--text", "Cool.")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"already-closed"}\n',
    });
  });

  it("persists an exact answer without its app's checkout, then projects in receipt order", async () => {
    const { base, coordinator, reader, tech } = setup();
    await tech("question", "open", "q-a", "--title", "Palette?", "--work", `${GAME}:ag-0001`);
    await tech("question", "open", "q-b", "--title", "Font?", "--work", `${GAME}:ag-0001`);
    const answer = (id: string, text: string) =>
      tech("question", "answer", id, "--work", `${GAME}:ag-0001`, "--text", text);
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
          projection: { reason: "app-unavailable", status: "failed" },
          text: "Use the warm palette.",
          work: "ag-0001",
        },
        state: "answered",
      },
      wake: {
        inboxPending: { command: "msg inbox", count: 1 },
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
    expect((await coordinator("question", "answer", "q-a")).err).toContain("not-owner");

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
    const repaired = await tech("question", "answer", "q-a");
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
      await tech("question", "open", id, "--title", "Which shade?", "--work", `${GAME}:ag-0001`);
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
    const decisions = async () =>
      ((await reader("question", "list")).json?.questions as { decision: string | null }[])
        .map(({ decision }) => decision)
        .filter((decision) => decision !== null);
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
    const project = (...args: string[]) => reader("question", "answer", id, ...args);
    const kept = await project("--store-only", "--work", `${GAME}:ag-0001`);
    expect(kept.json).toMatchObject({
      decision: null,
      duplicate: false,
      question: { answer: { text: exact, work: "ag-0001" }, state: "answered" },
      workFile: { path: null, status: "store-only", written: false },
    });
    expect(await decisions()).toEqual(numbered);
    expect(readFileSync(path, "utf8")).toBe(prior);
    expect((await coordinator("store", "rebuild")).code).toBe(EXIT_OK);
    const later = await tech("question", "answer", "q-border");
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
    expect((await tech("question", "answer", "q-border")).json).toMatchObject({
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
    const keep = (...args: string[]) => reader("question", "answer", "--store-only", ...args);
    expect((await keep()).code).toBe(EXIT_USAGE);
    expect((await keep("q-test", "--work", "")).code).toBe(EXIT_USAGE);
    expect((await keep("q-test")).err).toContain("missing");
    await tech("question", "open", "q-test", "--title", "Colour?");
    expect((await keep("q-test", "--work", `${GAME}:bad`)).err).toContain("invalid-work");
    expect((await keep("q-test")).err).toContain("question-unanswered");
    await tech("question", "answer", "q-test", "--text", "Green.");
    expect((await keep("q-test")).err).toContain("question-work-required");
    await tech("question", "answer", "q-test", "--work", `${GAME}:ag-0002`);
    expect((await keep("q-test", "--work", `${GAME}:ag-0001`)).err).toContain("work-mismatch");
    expect((await coordinator("question", "answer", "q-test", "--store-only")).err).toContain(
      "not-owner",
    );
    expect((await keep("q-test")).json).toMatchObject({ duplicate: false });
    gameRepository(base);
    await tech("question", "open", "q-other", "--title", "Font?", "--work", `${GAME}:ag-0001`);
    await tech("question", "answer", "q-other", "--text", "Sans.");
    expect((await keep("q-other")).err).toContain("question-already-numbered");
    // One call records the answer, supplies its work and keeps it in the store only.
    await tech("question", "open", "q-once", "--title", "Size?");
    const once = ["--text", "Large.", "--work", `${GAME}:ag-0001`, "--store-only"];
    expect((await tech("question", "answer", "q-once", ...once)).json).toMatchObject({
      decision: null,
      duplicate: false,
      question: { answer: { work: "ag-0001" }, state: "answered" },
      workFile: { status: "store-only", written: false },
    });
  });

  it("restores a missing writeback and refuses to overwrite a different line with the same number", async () => {
    const { base, tech } = setup();
    const repo = gameRepository(base);
    const path = join(repo, "docs", "work", "ag-0001.md");
    await tech("question", "open", "q-a", "--title", "Palette?", "--work", `${GAME}:ag-0001`);
    const recorded = await tech(
      "question",
      "answer",
      "q-a",
      "--work",
      `${GAME}:ag-0001`,
      "--text",
      "Yes.",
    );
    expect(recorded.json).toMatchObject({ workFile: { status: "applied" } });
    const written = readFileSync(path, "utf8");
    writeFileSync(path, WORK_FILE);
    const project = () => tech("question", "answer", "q-a");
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
    const result = await tech(
      "question",
      "answer",
      "q-a",
      "--work",
      `${GAME}:ag-0002`,
      "--text",
      "Yes.",
    );
    expect(result.json).toMatchObject({
      workFile: { reason: "work-file-missing", status: "failed" },
    });
    // The remote's HEAD ref names the default branch the main checkout must be on.
    git(repo, "remote", "add", "origin", join(repo, "unused-remote"));
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(repo, "checkout", "-q", "-b", "other");
    expect((await tech("question", "answer", "q-a")).json).toMatchObject({
      question: { state: "answered" },
      workFile: { reason: "main-checkout-not-main", status: "failed" },
    });
  });
});

describe("hold commands", () => {
  it("takes one TARGET positional after an optional hold ID", async () => {
    const { tech } = setup();
    const results = await Promise.all(
      [
        [],
        ["h-one", TECH_ROLE, "extra"],
        ["Bad Role"],
        ["--app", GAME],
        ["--role", TECH_ROLE],
        ["--work", `${GAME}:ag-0001`],
        [TECH_ROLE, "--owner", TECH_ROLE],
        [TECH_ROLE, "--native-id", TECH],
        [TECH_ROLE, "--worker", "builder"],
        [TECH_ROLE, "--target", "role"],
        [TECH_ROLE, "--scope", "all"],
        [`${GAME}/*`],
      ].map((args) => tech("hold", "set", ...args, "--reason", "Pause")),
    );
    for (const result of results) {
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
    expect((await tech("hold", "set", TECH_ROLE)).code).toBe(EXIT_USAGE);
    expect((await tech("hold", "release", "h-one", "--reason", "Done")).code).toBe(EXIT_USAGE);
    expect((await tech("hold", "list", "--role", TECH_ROLE)).code).toBe(EXIT_USAGE);
    expect((await tech("hold", "list")).json).toMatchObject({ holds: [] });
  });

  it("records the caller as owner and generates an ID from its role", async () => {
    const { layout, reader, tech } = setup();
    const set = (run: typeof tech, ...args: string[]) =>
      run("hold", "set", ...args, "--reason", "Pause");
    expect((await set(tech, TECH_ROLE)).json).toMatchObject({
      duplicate: false,
      hold: { id: "h-archies-dog-walks-tech-1", role: TECH_ROLE, scope: "role", state: "active" },
    });
    // An app address holds every role of the app.
    expect((await set(tech, GAME)).json).toMatchObject({
      hold: { id: "h-archies-dog-walks-tech-2", scope: `app:${GAME}` },
    });
    expect((await set(tech, ART_ROLE)).json).toMatchObject({
      hold: { role: TECH_ROLE, scope: `role:${ART_ROLE}` },
    });
    expect((await set(tech, "h-work", `${GAME}:ag-0001`)).json).toMatchObject({
      hold: { id: "h-work", role: TECH_ROLE, scope: `work:${GAME}:ag-0001` },
    });
    expect((await set(reader, ART_ROLE)).json).toMatchObject({
      hold: { id: "h-coordination-kit-operator-1", role: OPERATOR, scope: `role:${ART_ROLE}` },
    });
    expect((await set(tech, "nobody")).err).toBe('{"error":"address-unknown"}\n');
    expect((await set(tech, "nobody:ag-0001")).err).toBe('{"error":"app-unknown"}\n');
    expect((await set(tech, `${GAME}:bad`)).err).toBe('{"error":"invalid-scope"}\n');
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.event("hold.set:h-work")?.actor).toEqual({ nativeId: TECH, role: TECH_ROLE });
      expect(store.event("hold.set:h-coordination-kit-operator-1")?.actor).toEqual({
        nativeId: null,
        role: OPERATOR,
      });
      expect(store.rebuild()).toEqual(store.verify());
    } finally {
      store.close();
    }
    expect((await reader("hold", "list", ART_ROLE)).json).toMatchObject({
      holds: [
        { scope: `app:${GAME}` },
        { scope: `role:${ART_ROLE}` },
        { id: "h-coordination-kit-operator-1" },
      ],
    });
  });

  it("fences release to the owner or the operator and lists holds", async () => {
    const { coordinator, reader, stranger, tech } = setup();
    expect((await stranger("hold", "set", TECH_ROLE, "--reason", "Paused")).err).toBe(
      '{"error":"caller-unbound"}\n',
    );
    expect((await tech("hold", "set", "h-1", TECH_ROLE, "--reason", "Paused")).code).toBe(EXIT_OK);
    expect((await tech("hold", "set", "h-2", TECH_ROLE, "--reason", "Paused")).code).toBe(EXIT_OK);
    expect((await coordinator("hold", "release", "h-1")).err).toBe('{"error":"not-owner"}\n');
    expect((await reader("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [{ id: "h-1" }, { id: "h-2" }],
    });
    expect((await tech("hold", "release", "h-1")).json).toMatchObject({
      hold: { state: "released" },
    });
    expect((await reader("hold", "release", "h-2")).json).toMatchObject({
      hold: { state: "released" },
    });
    expect((await reader("hold", "list", "--state", "active")).json).toEqual({
      holds: [],
      schema: 1,
    });
  });

  it("guards the held role's wakes with the owner's hold and wakes it on release", async () => {
    const { coordinator, reader, tech } = setup();
    expect((await coordinator("hold", "set", "h-tech", TECH_ROLE, "--reason", "Wait")).code).toBe(
      EXIT_OK,
    );
    const sent = await reader("msg", "send", "--to", TECH_ROLE, "--body", "Queued.");
    expect(sent.json).toMatchObject({ wake: { status: "guarded" } });
    const id = (sent.json?.message as { id: string }).id;
    expect((await reader("msg", "show", id)).json).toMatchObject({
      wake: { blocker: { id: "h-tech", kind: "hold", owner: TECH_ROLE } },
    });
    expect((await tech("hold", "release", "h-tech")).err).toBe('{"error":"not-owner"}\n');
    expect((await coordinator("hold", "release", "h-tech")).json).toMatchObject({
      hold: { state: "released" },
      wakes: [{ role: TECH_ROLE, status: "accepted" }],
    });
  });

  it("replays a historical role policy hold as the held role's own hold", async () => {
    const { coordinator, layout, reader, tech } = setup();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    store.append({
      actor: { nativeId: null, role: null },
      key: "hold.policy-set:policy-tech",
      kind: "hold.policy-set",
      payload: {
        approval: "request-1",
        id: "policy-tech",
        issuer: null,
        reason: "User paused Tech.",
        scope: `role:${TECH_ROLE}`,
      },
    });
    store.close();
    expect((await reader("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [{ id: "policy-tech", role: TECH_ROLE, scope: "role", source: "user-policy" }],
    });
    const sent = await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Queued.");
    expect(sent.json).toMatchObject({ wake: { status: "guarded" } });
    const id = (sent.json?.message as { id: string }).id;
    expect((await reader("msg", "show", id)).json).toMatchObject({
      wake: { blocker: { id: "policy-tech", kind: "hold", owner: TECH_ROLE } },
    });
    expect(
      (await coordinator("hold", "set", "policy-tech", TECH_ROLE, "--reason", "x")).err,
    ).toContain("id-conflict");
    expect((await coordinator("hold", "release", "policy-tech")).err).toContain("not-owner");
    expect((await tech("hold", "release", "policy-tech")).json).toMatchObject({
      hold: { state: "released" },
      wakes: [{ role: TECH_ROLE, status: "accepted" }],
    });
    expect((await reader("store", "rebuild")).code).toBe(EXIT_OK);
    expect((await reader("hold", "list", "--state", "active")).json).toMatchObject({ holds: [] });
  });

  it("withholds a wake while the hold is active and wakes the owner on release", async () => {
    const { coordinator, tech } = setup();
    await tech("hold", "set", "h-1", TECH_ROLE, "--reason", "Paused");
    const sent = await coordinator("msg", "send", "--to", TECH_ROLE, "--body", "Hello.");
    expect(sent.json).toMatchObject({ wake: { status: "guarded" } });
    const released = await tech("hold", "release", "h-1");
    expect(released.json).toMatchObject({ wakes: [{ role: TECH_ROLE, status: "accepted" }] });
  });
});

describe("app holds", () => {
  it("holds every role of an app, including roles added later, and wakes each on release", async () => {
    const { coordinator, layout, reader } = setup();
    expect(
      (await coordinator("hold", "set", "h-app", GAME, "--reason", "Cutover")).json,
    ).toMatchObject({ hold: { id: "h-app", role: "game-coordinator", scope: `app:${GAME}` } });
    const sent = await reader("msg", "send", "--to", TECH_ROLE, "--body", "Queued.");
    expect(sent.json).toMatchObject({ wake: { status: "guarded" } });
    const id = (sent.json?.message as { id: string }).id;
    expect((await reader("msg", "show", id)).json).toMatchObject({
      wake: { blocker: { id: "h-app", kind: "hold", owner: TECH_ROLE } },
    });
    expect((await reader("hold", "list", ART_ROLE)).json).toMatchObject({
      holds: [{ id: "h-app" }],
    });
    expect((await reader("hold", "list", GAME)).json).toMatchObject({ holds: [{ id: "h-app" }] });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(holdGuard(store, `${GAME}/sound`)).toMatchObject({ reason: "recipient-hold-active" });
      expect(holdGuard(store, "game-coordinator")).toEqual({ status: "clear" });
    } finally {
      store.close();
    }
    const released = await coordinator("hold", "release", "h-app");
    expect((released.json?.wakes as { role: string }[]).map(({ role }) => role)).toEqual(
      layout.config.apps[GAME]!.roles,
    );
    expect(released.json?.wakes).toContainEqual({ role: TECH_ROLE, status: "accepted" });
  });

  it("replays historical app holds as app holds and lists ones that no longer map", async () => {
    const { coordinator, layout, reader } = setup();
    const store = Store.forLayout(TEST_CONTEXT, layout);
    const actor = { nativeId: null, role: null };
    store.append({
      actor: { nativeId: COORDINATOR, role: "game-coordinator" },
      key: "hold.set:old-app",
      kind: "hold.set",
      payload: {
        id: "old-app",
        reason: "Earlier.",
        role: "game-coordinator",
        scope: `app:${GAME}`,
      },
    });
    store.append({
      actor,
      key: "hold.policy-set:policy-app",
      kind: "hold.policy-set",
      payload: {
        approval: "r-1",
        id: "policy-app",
        issuer: null,
        reason: "Paused.",
        scope: `app:${GAME}`,
      },
    });
    store.append({
      actor,
      key: "hold.policy-set:policy-gone",
      kind: "hold.policy-set",
      payload: {
        approval: "r-2",
        id: "policy-gone",
        issuer: null,
        reason: "Gone.",
        scope: "app:retired-app",
      },
    });
    store.close();
    expect((await reader("hold", "list", ART_ROLE)).json).toMatchObject({
      holds: [{ id: "old-app" }, { id: "policy-app", source: "user-policy" }],
    });
    expect((await reader("hold", "list", "--state", "active")).json).toMatchObject({
      holds: [
        { id: "old-app" },
        { id: "policy-app" },
        { id: "policy-gone", scope: "app:retired-app" },
      ],
    });
    const sent = await reader("msg", "send", "--to", ART_ROLE, "--body", "Queued.");
    const id = (sent.json?.message as { id: string }).id;
    expect((await reader("msg", "show", id)).json).toMatchObject({
      wake: { blocker: { id: "old-app", kind: "hold" } },
    });
    expect((await coordinator("hold", "release", "old-app")).json).toMatchObject({
      hold: { state: "released" },
    });
    expect((await reader("hold", "release", "policy-app")).json).toMatchObject({
      hold: { state: "released" },
    });
    expect((await reader("store", "rebuild")).code).toBe(EXIT_OK);
  });
});
