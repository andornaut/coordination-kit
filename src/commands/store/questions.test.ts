import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runningServer } from "../../adapters/claude/testFixture.ts";
import { wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { OPERATOR } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { TEST_CONTEXT } from "../../core/testFixtures.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
import { Store } from "../../store/db.ts";
import { dependentQuestions } from "../../store/decisions/codexQuestions.ts";
import { holdGuard } from "../../store/decisions/questions.ts";
import { ART, COORDINATOR, GAME, storeFixture, TECH, withStore } from "../../store/testStore.ts";
import { cliAt } from "../../testCli.ts";
import { git } from "../../work/testLive.ts";

const TECH_CREW = "archies-dog-walks/tech";
const ART_CREW = "archies-dog-walks/art";
const OTHER = "00000000-0000-4000-8000-0000000000e9";
const ROTATED = "00000000-0000-4000-8000-0000000000f1";

const WORK_FILE = `---
id: ag-0001
title: "Pick the palette"
status: approved
approved: user, 2026-11-18
crew: archies-dog-walks/art
---

## Scope

Pick the palette.

## Decisions

None yet.

## Outcome

Pending.
`;

/** The game repository on `main` with one work file, and the tech crew's worktree on `tech`. */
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

function pendingHint(id: string, crew = TECH_CREW): string {
  return (
    `Hint: question ${id} stays pending, and its wake guard withholds send-time wakes to ` +
    `${crew} until it is answered or cancelled.\n`
  );
}

/** A refusal line of `question answer` on a question that stays pending. */
function pendingRefusal(error: string, id: string, crew = TECH_CREW): string {
  return `${JSON.stringify({ error, pending: { question: id, wakeGuard: crew } })}\n`;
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
  it("opens a question as the session's crew and lets the operator answer it", async () => {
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
    expect((await reader(...open, "--crew", ART_CREW)).code).toBe(EXIT_USAGE);
    const opened = await art(...open);
    expect(opened.code, opened.err).toBe(EXIT_OK);
    expect(opened.json).toMatchObject({
      question: {
        codex: { thread: ART },
        crew: ART_CREW,
        dependsOn: [{ id: "ag-0001", repository: GAME }],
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
      question: { crew: ART_CREW, state: "answered" },
    });
    const store = Store.readLayout(TEST_CONTEXT, layout)!;
    try {
      expect(store.eventByKey(`question.opened:${id}`)?.actor).toEqual({
        conversation: ART,
        crew: ART_CREW,
      });
      expect(store.eventByKey(`question.answer-recorded:${id}`)?.actor).toEqual({
        conversation: null,
        crew: OPERATOR,
      });
    } finally {
      store.close();
    }
  });

  it("fences open, answer and cancel to the owning crew's sessions", async () => {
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
      question: { crew: TECH_CREW, id: "q-archies-dog-walks-tech-1", state: "pending" },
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
        codex: { thread: ART },
        dependsOn: [{ id: "ag-0001", repository: GAME }],
        options: [
          { description: "High saturation", label: "Warm" },
          { description: "Low saturation", label: "Cool" },
        ],
        title,
      },
    });
    await coordinator("msg", "send", "--to", ART_CREW, "--body", "Independent work.");
    expect((await art("crew", "join")).json).toMatchObject({
      counts: { inbox: 1, questions: 1 },
      next: "msg inbox",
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
      crew: TECH_CREW,
      id,
      options: [{ label: "Warm" }, { label: "Cool" }],
      session: "archie-tech",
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
    const refused = await tech(...answer, "--by", TECH_CREW);
    expect(refused.err).toBe(pendingRefusal("invalid-by", id));
    expect((await reader("question", "list", "--state", "pending")).json).toMatchObject({
      questions: [question],
    });
    expect((await tech(...answer)).json).toMatchObject({
      question: { ...question, answer: { by: "user", text: "Warm" }, state: "answered" },
    });
  });

  it("lets another session of the crew answer or cancel its Codex questions", async () => {
    const { art, base, coordinator, layout, root } = setup();
    const open = (id: string) =>
      art("question", "open", id, "--title", `${id}?`, "--depends-on", `${GAME}:ag-0001`);
    const opened = await Promise.all(["q-answer", "q-cancel"].map(open));
    expect(opened.map(({ code }) => code)).toEqual([EXIT_OK, EXIT_OK]);
    registerSessions(layout, [{ conversation: ROTATED, crew: ART_CREW }]);
    const moved = cliAt(root, base, { CLAUDE_CODE_SESSION_ID: ROTATED, PATH: process.env.PATH });
    const verbs: readonly (readonly string[])[] = [
      ["answer", "q-answer", "--work", `${GAME}:ag-0001`, "--text", "Yes."],
      ["cancel", "q-cancel", "--reason", "Not needed."],
    ];
    const refused = await Promise.all(verbs.map((verb) => coordinator("question", ...verb)));
    expect(refused.map(({ err }) => err)).toEqual([
      pendingRefusal("not-owner", "q-answer", ART_CREW),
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

  it("prints the decision line with the next free number and leaves the work file as is", async () => {
    const { base, coordinator, layout, reader, tech } = setup();
    await runningServer(layout, TECH_SESSION);
    await tech("question", "open", "q-early", "--title", "Size?", "--work", `${GAME}:ag-0001`);
    await tech("question", "open", "q-palette", "--title", "Palette?", "--work", `${GAME}:ag-0001`);
    const answer = (id: string, text: string, ...rest: string[]) =>
      tech("question", "answer", id, "--text", text, ...rest);
    // Without the app's checkout the line has no number.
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
      err: pendingRefusal("not-owner", "q-palette"),
    });
    expect((await answer("q-palette", "Warm.", "--work", `${GAME}:ag-0002`)).err).toBe(
      pendingRefusal("work-mismatch", "q-palette"),
    );
    expect(
      (await coordinator("msg", "send", "--to", TECH_CREW, "--body", "Queued work.")).json,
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
    await tech("question", "open", "q-font", "--title", "Font?");
    expect((await answer("q-font", "Sans.")).json).toMatchObject({
      decisionLine: `- D<n> (user, ${at}; answers q-font): Sans.`,
      question: { answer: { work: null } },
    });
    await tech("question", "open", "q-other", "--title", "Other?");
    expect((await answer("q-other", "Yes.", "--work", `${GAME}:ag-0002`)).json).toMatchObject({
      decisionLine: `- D<n> (user, ${at}; answers q-other): Yes.`,
      question: { answer: { work: "ag-0002" } },
    });
    expect((await reader("question", "list", TECH_CREW, "--state", "answered")).json).toMatchObject(
      {
        questions: [
          { id: "q-early" },
          { answer: { text: "Use the warm palette." }, id: "q-palette" },
          { id: "q-font" },
          { id: "q-other" },
        ],
      },
    );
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
    expect((await answer()).code).toBe(EXIT_USAGE);
    expect((await answer("--text", "Warm.")).code).toBe(EXIT_OK);
    expect(await answer("--text", "Cool.")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"already-closed"}\n',
    });
  });
});

describe("hold commands", () => {
  it("takes one TARGET positional after an optional hold ID", async () => {
    const { tech } = setup();
    const results = await Promise.all(
      [
        [],
        ["h-one", TECH_CREW, "extra"],
        ["Bad Crew"],
        ["--app", GAME],
        ["--crew", TECH_CREW],
        ["--work", `${GAME}:ag-0001`],
        [TECH_CREW, "--owner", TECH_CREW],
        [TECH_CREW, "--conversation-id", TECH],
        [TECH_CREW, "--worker", "builder"],
        [TECH_CREW, "--target", "crew"],
        [TECH_CREW, "--scope", "all"],
        [`${GAME}/*`],
      ].map((args) => tech("hold", "set", ...args, "--reason", "Pause")),
    );
    for (const result of results) {
      expect(result).toMatchObject({ code: EXIT_USAGE, out: "" });
    }
    expect((await tech("hold", "set", TECH_CREW)).code).toBe(EXIT_USAGE);
    expect((await tech("hold", "release", "h-one", "--reason", "Done")).code).toBe(EXIT_USAGE);
    expect((await tech("hold", "list", "--crew", TECH_CREW)).code).toBe(EXIT_USAGE);
    expect((await tech("hold", "list")).json).toMatchObject({ holds: [] });
  });

  it("records the caller as owner and generates an ID from its crew", async () => {
    const { layout, reader, tech } = setup();
    const set = (run: typeof tech, ...args: string[]) =>
      run("hold", "set", ...args, "--reason", "Pause");
    expect((await set(tech, TECH_CREW)).json).toMatchObject({
      duplicate: false,
      hold: { crew: TECH_CREW, id: "h-archies-dog-walks-tech-1", scope: "crew", state: "active" },
    });
    // An app address holds every crew of the app.
    expect((await set(tech, GAME)).json).toMatchObject({
      hold: { id: "h-archies-dog-walks-tech-2", scope: `app:${GAME}` },
    });
    expect((await set(tech, ART_CREW)).json).toMatchObject({
      hold: { crew: TECH_CREW, scope: `crew:${ART_CREW}` },
    });
    expect((await set(tech, "h-work", `${GAME}:ag-0001`)).json).toMatchObject({
      hold: { crew: TECH_CREW, id: "h-work", scope: `work:${GAME}:ag-0001` },
    });
    expect((await set(reader, ART_CREW)).json).toMatchObject({
      hold: { crew: OPERATOR, id: "h-coordination-kit-operator-1", scope: `crew:${ART_CREW}` },
    });
    expect((await set(tech, "nobody")).err).toBe('{"error":"address-unknown"}\n');
    expect((await set(tech, "nobody:ag-0001")).err).toBe('{"error":"app-unknown"}\n');
    expect((await set(tech, `${GAME}:bad`)).err).toBe('{"error":"invalid-scope"}\n');
    withStore(layout, (store) => {
      expect(store.event("hold.set:h-work")?.actor).toEqual({
        conversation: TECH,
        crew: TECH_CREW,
      });
      expect(store.event("hold.set:h-coordination-kit-operator-1")?.actor).toEqual({
        conversation: null,
        crew: OPERATOR,
      });
      expect(store.rebuild()).toEqual(store.verify());
    });
    expect((await reader("hold", "list", ART_CREW)).json).toMatchObject({
      holds: [
        { scope: `app:${GAME}` },
        { scope: `crew:${ART_CREW}` },
        { id: "h-coordination-kit-operator-1" },
      ],
    });
  });

  it("fences release to the owner or the operator and lists holds", async () => {
    const { coordinator, reader, stranger, tech } = setup();
    expect((await stranger("hold", "set", TECH_CREW, "--reason", "Paused")).err).toBe(
      '{"error":"caller-unbound"}\n',
    );
    expect((await tech("hold", "set", "h-1", TECH_CREW, "--reason", "Paused")).code).toBe(EXIT_OK);
    expect((await tech("hold", "set", "h-2", TECH_CREW, "--reason", "Paused")).code).toBe(EXIT_OK);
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

  it("guards the held crew's wakes with the owner's hold and wakes it on release", async () => {
    const { coordinator, layout, reader, tech } = setup();
    await runningServer(layout, TECH_SESSION);
    expect((await coordinator("hold", "set", "h-tech", TECH_CREW, "--reason", "Wait")).code).toBe(
      EXIT_OK,
    );
    const sent = await reader("msg", "send", "--to", TECH_CREW, "--body", "Queued.");
    expect(sent.json).toMatchObject({ wake: { status: "refused" } });
    const id = (sent.json?.message as { id: string }).id;
    expect((await reader("msg", "show", id)).json).toMatchObject({
      wake: { blocker: { id: "h-tech", kind: "hold", owner: TECH_CREW } },
    });
    expect((await tech("hold", "release", "h-tech")).err).toBe('{"error":"not-owner"}\n');
    expect((await coordinator("hold", "release", "h-tech")).json).toMatchObject({
      hold: { state: "released" },
      wakes: [{ crew: TECH_CREW, status: "accepted" }],
    });
  });
});

describe("app holds", () => {
  it("holds every crew of an app, including crews added later, and wakes each on release", async () => {
    const { coordinator, layout, reader } = setup();
    await runningServer(layout, TECH_SESSION);
    expect(
      (await coordinator("hold", "set", "h-app", GAME, "--reason", "Cutover")).json,
    ).toMatchObject({ hold: { crew: "game-coordinator", id: "h-app", scope: `app:${GAME}` } });
    const sent = await reader("msg", "send", "--to", TECH_CREW, "--body", "Queued.");
    expect(sent.json).toMatchObject({ wake: { status: "refused" } });
    const id = (sent.json?.message as { id: string }).id;
    expect((await reader("msg", "show", id)).json).toMatchObject({
      wake: { blocker: { id: "h-app", kind: "hold", owner: TECH_CREW } },
    });
    expect((await reader("hold", "list", ART_CREW)).json).toMatchObject({
      holds: [{ id: "h-app" }],
    });
    expect((await reader("hold", "list", GAME)).json).toMatchObject({ holds: [{ id: "h-app" }] });
    withStore(layout, (store) => {
      expect(holdGuard(store, `${GAME}/sound`)).toMatchObject({ reason: "recipient-hold-active" });
      expect(holdGuard(store, "game-coordinator")).toEqual({ status: "clear" });
    });
    const released = await coordinator("hold", "release", "h-app");
    expect((released.json?.wakes as { crew: string }[]).map(({ crew }) => crew)).toEqual(
      layout.config.apps[GAME]!.crews,
    );
    expect(released.json?.wakes).toContainEqual({ crew: TECH_CREW, status: "accepted" });
  });
});
