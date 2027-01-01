import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runningClient } from "../../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { OPERATOR } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
import { Store } from "../../store/db.ts";
import { ART, COORDINATOR, GAME, storeFixture, TECH } from "../../store/testStore.ts";
import { cliAt, refusalLine, runCli } from "../../testCli.ts";
import { git } from "../../work/testLive.ts";

const TECH_ADDRESS = "archies-dog-walks/tech";
const ART_ADDRESS = "archies-dog-walks/art";
const OTHER = "00000000-0000-4000-8000-0000000000e9";
const ROTATED = "00000000-0000-4000-8000-0000000000f1";

const WORK_FILE = `---
id: ag-0001
title: "Pick the palette"
status: approved
approved: user, 2026-11-18
role: archies-dog-walks/art
---

## Scope

Pick the palette.

## Decisions

None yet.

## Outcome

Pending.
`;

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

const TECH_SESSION = "archie-tech";

function setup() {
  const fixture = storeFixture();
  const env = (id: string) => ({ CLAUDE_CODE_SESSION_ID: id, PATH: process.env.PATH });
  return {
    ...fixture,
    art: cliAt(fixture.root, fixture.base, { CODEX_THREAD_ID: ART, PATH: process.env.PATH }),
    coordinator: cliAt(fixture.root, fixture.base, env(COORDINATOR)),
    reader: cliAt(fixture.root, fixture.base, { PATH: process.env.PATH }),
    stranger: cliAt(fixture.root, fixture.base, env(OTHER)),
    tech: cliAt(fixture.root, fixture.base, env(TECH)),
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
      "--text",
      "Choose?",
      "--option",
      "Proceed",
      "--option",
      "Pause",
    ];
    expect(await reader(...open)).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("session-required"),
    });
    expect((await reader(...open, "--role", ART_ADDRESS)).code).toBe(EXIT_USAGE);
    const opened = await art(...open);
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      question: {
        codex: { thread: ART },
        address: ART_ADDRESS,
        state: "pending",
      },
    });
    expect((await reader("question", "answer", id, "--text", "Proceed")).json).toMatchObject({
      question: { address: ART_ADDRESS, state: "answered" },
    });
    const store = Store.readLayout(layout)!;
    try {
      expect(store.event(`question.opened:${id}`)?.actor).toEqual({
        conversation: ART,
        address: ART_ADDRESS,
      });
      expect(store.event(`question.answer-recorded:${id}`)?.actor).toEqual({
        conversation: null,
        address: OPERATOR,
      });
    } finally {
      store.close();
    }
  });

  it("tells the asking session once the answer that the operator records", async () => {
    const { layout, reader, tech } = setup();
    await runningClient(layout, TECH_SESSION);
    await tech("question", "open", "q-1", "--text", "Ship it?");
    expect((await reader("question", "answer", "q-1", "--text", "Yes")).json).toMatchObject({
      wake: { status: "accepted" },
    });
    expect(existsSync(wakeFilePath(layout, TECH_SESSION))).toBe(true);
    await reader("question", "answer", "q-1", "--text", "Yes");
    const listed = (await tech("msg", "list")).json as { messages: { body: string }[] };
    expect(listed.messages.map(({ body }) => body)).toEqual([
      "The user answered your question q-1.\nQuestion: Ship it?\nAnswer: Yes\n",
    ]);
    // It knows the answers that it records itself.
    await tech("question", "open", "q-2", "--text", "Again?");
    await tech("question", "answer", "q-2", "--text", "No");
    expect((await tech("msg", "list")).json).toMatchObject({
      messages: [{ session: TECH_SESSION }],
    });
  });

  it("fences open, answer and cancel to the owning role's sessions", async () => {
    const { coordinator, reader, stranger, tech } = setup();
    expect((await reader("question", "open", "--text", "Ship it?")).err).toContain(
      "session-required",
    );
    expect((await stranger("question", "open", "--text", "Ship it?")).err).toContain(
      "caller-unbound",
    );
    const opened = await tech(
      "question",
      "open",
      "--text",
      "Ship it?",
      "--work",
      `${GAME}:ag-0001`,
    );
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      duplicate: false,
      question: { address: TECH_ADDRESS, id: "q-archies-dog-walks-tech-1", state: "pending" },
      schema: 3,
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
      refusalLine("owner-mismatch"),
      refusalLine("owner-mismatch"),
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

  it("persists a Codex prompt before presentation and shows it on resume", async () => {
    const { art, coordinator, reader } = setup();
    const text = "Choose the palette.\nWhich option should ship?";
    const opened = await art(
      "question",
      "open",
      "q-codex",
      "--text",
      text,
      "--option",
      "Warm",
      "--option",
      "Cool",
    );
    expect(opened.json).toMatchObject({
      question: {
        codex: { thread: ART },
        options: [{ label: "Warm" }, { label: "Cool" }],
        text,
      },
    });
    await coordinator("msg", "send", "--to", ART_ADDRESS, "--body", "Independent work.");
    expect((await art("session", "join")).json).toMatchObject({
      counts: { messages: 1, questions: 1 },
      next: "msg list",
    });
    expect((await reader("question", "list", "--state", "pending")).json).toMatchObject({
      questions: [{ id: "q-codex", state: "pending" }],
    });
  });

  it("lets another session of the role answer or cancel its Codex questions", async () => {
    const { art, base, coordinator, layout, root } = setup();
    const open = (id: string) => art("question", "open", id, "--text", `${id}?`);
    const opened = await Promise.all(["q-answer", "q-cancel"].map(open));
    expect(opened.map(({ code }) => code)).toEqual([EXIT_OK, EXIT_OK]);
    registerSessions(layout, [{ conversation: ROTATED, address: ART_ADDRESS }]);
    const moved = cliAt(root, base, { CLAUDE_CODE_SESSION_ID: ROTATED, PATH: process.env.PATH });
    const verbs: readonly (readonly string[])[] = [
      ["answer", "q-answer", "--work", `${GAME}:ag-0001`, "--text", "Yes."],
      ["cancel", "q-cancel", "--reason", "Not needed."],
    ];
    const refused = await Promise.all(verbs.map((verb) => coordinator("question", ...verb)));
    expect(refused.map(({ err }) => err)).toEqual([
      refusalLine("owner-mismatch"),
      refusalLine("owner-mismatch"),
    ]);
    const results = await Promise.all(verbs.map((verb) => moved("question", ...verb)));
    expect(results.map(({ code, err }) => [code, err])).toEqual(verbs.map(() => [EXIT_OK, ""]));
    expect(results.map(({ json }) => (json!.question as { state: string }).state)).toEqual([
      "answered",
      "cancelled",
    ]);
    expect((await moved("question", ...verbs[1]!)).json).toMatchObject({ duplicate: true });
    const changed = await moved("question", "cancel", "q-cancel", "--reason", "Other.");
    expect(changed.err).toBe(refusalLine("question-closed"));
  });

  it("prints the decision line with the next free number and leaves the work file as is", async () => {
    const { base, coordinator, layout, reader, tech } = setup();
    await runningClient(layout, TECH_SESSION);
    await tech("question", "open", "q-early", "--text", "Size?", "--work", `${GAME}:ag-0001`);
    await tech("question", "open", "q-palette", "--text", "Palette?", "--work", `${GAME}:ag-0001`);
    const answer = (id: string, text: string, ...rest: string[]) =>
      tech("question", "answer", id, "--text", text, ...rest);
    // Without the project's checkout the line has no number.
    const early = await answer("q-early", "Large.");
    expect(early.code, early.err).toBe(EXIT_OK);
    const at = (early.json!.question as { answer: { at: string } }).answer.at.slice(0, 10);
    expect(early.json!.decisionLine).toBe(`- D<n> (user, ${at}; answers q-early): Large.`);
    const repo = gameRepository(base);
    const path = join(repo, "docs", "work", "ag-0001.md");
    const decided = WORK_FILE.replace("None yet.", "- D1 (user, 2026-11-18): Existing choice.");
    writeFileSync(path, decided);
    expect(await coordinator("question", "answer", "q-palette", "--text", "Warm.")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("owner-mismatch"),
    });
    expect((await answer("q-palette", "Warm.", "--work", `${GAME}:ag-0002`)).err).toBe(
      refusalLine("work-mismatch"),
    );
    expect(
      (await coordinator("msg", "send", "--to", TECH_ADDRESS, "--body", "Queued work.")).json,
    ).toMatchObject({ wake: { status: "refused" } });
    const answered = await answer("q-palette", "Use the warm palette.");
    expect(answered.code, answered.err).toBe(EXIT_OK);
    expect(answered.json).toMatchObject({
      decisionLine: `- D2 (user, ${at}; answers q-palette): Use the warm palette.`,
      duplicate: false,
      question: { answer: { by: "user", work: "ag-0001" }, state: "answered" },
      wake: { status: "accepted" },
    });
    expect(existsSync(wakeFilePath(layout, TECH_SESSION))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(decided);
    // A repeat prints the line the agent added, not the next number.
    const line = answered.json!.decisionLine as string;
    const later = "- D3 (user, 2026-11-19): Later choice.";
    const added = decided.replace("Existing choice.", `Existing choice.\n${line}\n${later}`);
    writeFileSync(path, added);
    expect((await answer("q-palette", "Use the warm palette.")).json).toMatchObject({
      decisionLine: line,
      duplicate: true,
    });
    // Two lines for the question tie neither to it.
    writeFileSync(path, added.replace(later, line.replace("- D2", "- D4")));
    expect((await answer("q-palette", "Use the warm palette.")).json).toMatchObject({
      decisionLine: line.replace("- D2", "- D<n>"),
    });
    // An answer without a work item, or with a missing work file, has no number.
    await tech("question", "open", "q-font", "--text", "Font?");
    expect((await answer("q-font", "Sans.")).json).toMatchObject({
      decisionLine: `- D<n> (user, ${at}; answers q-font): Sans.`,
      question: { answer: { work: null } },
    });
    await tech("question", "open", "q-other", "--text", "Other?");
    expect((await answer("q-other", "Yes.", "--work", `${GAME}:ag-0002`)).json).toMatchObject({
      decisionLine: `- D<n> (user, ${at}; answers q-other): Yes.`,
      question: { answer: { work: "ag-0002" } },
    });
    expect(
      (await reader("question", "list", ART_ADDRESS, TECH_ADDRESS, "--state", "answered")).json,
    ).toMatchObject({
      questions: [
        { id: "q-early" },
        { answer: { text: "Use the warm palette." }, id: "q-palette" },
        { id: "q-font" },
        { id: "q-other" },
      ],
    });
  });

  it("takes a question and an answer from files, and each within its limit", async () => {
    const { base, reader, tech } = setup();
    const file = (name: string, text: string) => {
      writeFileSync(join(base, name), text);
      return ["--text-file", name];
    };
    const open = (id: string, ...rest: string[]) => tech("question", "open", id, ...rest);
    const answer = (...rest: string[]) => reader("question", "answer", "q-1", ...rest);
    const refused = { code: EXIT_REFUSED, err: refusalLine("text-invalid") };
    const asked = await open("q-1", ...file("ask.txt", 'Which?\n\n- One\n- "Two"\n'));
    expect(asked.json).toMatchObject({ question: { text: 'Which?\n\n- One\n- "Two"' } });
    expect(await open("q-2", ...file("long.txt", "x".repeat(4001)))).toMatchObject(refused);
    expect((await open("q-2", ...file("long.txt", `${"é".repeat(3999)}\u{1F600}\n`))).code).toBe(
      EXIT_OK,
    );
    expect((await open("a".repeat(65), "--text", "Which?")).code).toBe(EXIT_USAGE);
    expect((await open("a".repeat(64), "--text", "Which?")).code).toBe(EXIT_OK);
    expect((await open("q-3", "--text", "Which?", "--text-file", "ask.txt")).code).toBe(EXIT_USAGE);
    expect(await answer(...file("lines.txt", "Two\nlines\n"))).toMatchObject(refused);
    expect(await answer(...file("blank.txt", "One\n\n"))).toMatchObject(refused);
    expect(await answer(...file("windows.txt", "One\r\n"))).toMatchObject(refused);
    expect(await answer(...file("long.txt", "x".repeat(4001)))).toMatchObject(refused);
    expect(await answer(...file("nul.txt", "One\0"))).toMatchObject(refused);
    const words = `It's "two", $HOME. ${"x".repeat(3980)}\u{1F600}`;
    const answered = await answer(...file("answer.txt", `${words}\n`));
    expect(answered.json).toMatchObject({ question: { answer: { text: words } } });
  });

  it("says in text that a refused answer leaves its question pending", async () => {
    const { base, root, tech } = setup();
    await tech("question", "open", "q-held", "--text", "Palette?");
    const hint = "Hint: question q-held is still pending\n";
    const answer = (...rest: string[]) => tech("question", "answer", "q-held", ...rest);
    expect(await answer("--text", "See /home/fixture/notes.")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("text-not-public"),
    });
    const inText = (...rest: string[]) =>
      runCli(base, { CLAUDE_CODE_SESSION_ID: TECH, PATH: process.env.PATH }, [
        ...["--workspace", root, "question", "answer", "q-held", ...rest],
      ]);
    expect((await inText("--text", "See /home/fixture/notes.")).err).toMatch(
      /\(text-not-public\)\nHint: question q-held is still pending\n$/u,
    );
    const refused = await inText("--text", "");
    expect(refused.code).toBe(EXIT_USAGE);
    expect(refused.err).toMatch(/\nHint: run coordination-kit question answer --help\n$/);
    expect(refused.err).not.toContain(hint);
    expect((await answer()).code).toBe(EXIT_USAGE);
    expect((await answer("--text", "Warm.")).code).toBe(EXIT_OK);
    expect(await answer("--text", "Cool.")).toMatchObject({
      code: EXIT_REFUSED,
      err: refusalLine("question-closed"),
    });
  });
});
