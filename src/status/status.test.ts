import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { statusText } from "../commands/statusText.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { CLAUDE_COORDINATOR, CLAUDE_TECH, CODEX_TECH, TEST_CONTEXT } from "../core/testFixtures.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { Store } from "../store/db.ts";
import { openQuestion } from "../store/decisions/questions.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { StoreError } from "../store/types.ts";
import { cliAt, runCli } from "../testCli.ts";
import { collectStatus, type StatusReport } from "./collect.ts";
import { storeUnavailableReason } from "./sources.ts";

const GAME = "sample-game";
const KIT = "sample-kit";
const TECH_CREW = `${GAME}/tech`;
const UNREAD = "00000000-0000-4000-8000-000000000970";
/** A malformed address, which every command reports as a usage error. */
const MALFORMED = expect.objectContaining({ kind: "malformed" });

/** Fixture roots, removed after the file's tests. */
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

/**
 * A configuration, a registry and a store with a pending question, an unread message and the
 * events of a hold, which an older release recorded and which project nothing.
 * Status reads no app checkout, so no app has one; the root is an empty Git checkout with its state
 * ignored, as the store requires.
 */
function buildFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "status-fixture-"));
  roots.push(root);
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  writeFileSync(
    join(root, "coordination-kit.json"),
    `${JSON.stringify({
      apps: {
        [GAME]: {
          defaultCrew: "tech",
          name: "Sample",
          short: "sample",
          path: `../${GAME}`,
          crews: ["art", "gameplay", "tech"],
        },
        "game-coordinator": { path: ".", short: "coord" },
        [KIT]: { path: `../${KIT}`, short: "kit" },
      },
      schema: 3,
    })}\n`,
  );
  const layout = loadLayout(root);
  registerSessions(layout, [
    { conversation: CLAUDE_COORDINATOR, crew: "game-coordinator" },
    { conversation: CODEX_TECH, crew: `${GAME}/art`, harness: "codex" },
    { conversation: CLAUDE_TECH, crew: `${GAME}/tech` },
  ]);

  const store = Store.forLayout(TEST_CONTEXT, layout);
  const importer = { conversation: null, crew: "game-coordinator" };
  openQuestion(
    store,
    { conversation: CODEX_TECH, crew: TECH_CREW },
    {
      codex: { thread: CODEX_TECH },
      dependsOn: [{ id: "sg-0001", repository: GAME }],
      id: "exact-question",
      options: [{ label: "First", description: "First candidate." }, { label: "Second" }],
      title: "Choose a revision",
      work: "sg-0001",
    },
  );
  sendMessage(store, importer, {
    body: "Unread status fixture.",
    id: UNREAD,
    to: TECH_CREW,
  });
  const holder = { conversation: CLAUDE_TECH, crew: TECH_CREW };
  store.append({
    actor: holder,
    key: "hold.set:exact-hold",
    kind: "hold.set",
    payload: { crew: TECH_CREW, id: "exact-hold", reason: "Waiting for a check", scope: "crew" },
  });
  store.append({
    actor: holder,
    key: "hold.set:open-hold",
    kind: "hold.set",
    payload: { crew: TECH_CREW, id: "open-hold", reason: "Paused", scope: `app:${GAME}` },
  });
  store.append({
    actor: holder,
    key: "hold.released:exact-hold",
    kind: "hold.released",
    payload: { id: "exact-hold" },
  });
  store.close();
  return root;
}

function run(root: string, ...addresses: string[]): StatusReport {
  return collectStatus(root, addresses);
}

async function cli(root: string, ...args: string[]) {
  const { code, err, out } = await cliAt(root, "/nonexistent", {})("status", ...args);
  return { code, err, out };
}

describe("status", () => {
  let fixture: string;

  beforeAll(() => {
    fixture = buildFixture();
  });

  it("reports only the store sections", async () => {
    const json = await cli(fixture);
    expect(json.code, json.err).toBe(EXIT_OK);
    const status = JSON.parse(json.out) as StatusReport;
    expect(Object.keys(status).sort()).toEqual([
      "complete",
      "filters",
      "pendingQuestions",
      "root",
      "schema",
      "staleServers",
      "store",
      "unread",
      "wakes",
    ]);
    expect(status).toMatchObject({
      complete: true,
      filters: { addresses: [] },
      schema: 5,
      staleServers: [],
      store: { status: "available" },
      wakes: { paused: false },
    });
  });

  it("scopes the store sections by address", () => {
    const tech = run(fixture, TECH_CREW);
    expect(tech.filters).toEqual({ addresses: [TECH_CREW] });
    expect(tech.pendingQuestions).toMatchObject([{ id: "exact-question", work: "sg-0001" }]);
    expect(tech.unread).toMatchObject([
      { id: UNREAD, to: TECH_CREW, wake: { outcome: "unknown" } },
    ]);
    const kit = run(fixture, KIT);
    expect([kit.pendingQuestions, kit.unread]).toEqual([[], []]);
    // Several addresses select the crews of each.
    const both = run(fixture, KIT, TECH_CREW);
    expect(both.pendingQuestions).toEqual(tech.pendingQuestions);
    expect(both.unread).toEqual(tech.unread);
    expect(() => run(fixture, "nowhere")).toThrow("unknown app: nowhere");
    expect(() => run(fixture, "No/where")).toThrow(MALFORMED);
  });

  it("prints a partial report, then fails with the cause, when the store is unavailable", async () => {
    const pointed = buildFixture();
    // A file that is no batch makes the journal unreadable.
    const batches = join(pointed, ".coordination-kit", "coordination", "journal", "batches");
    writeFileSync(join(batches, "stray"), "");
    const result = await cli(pointed);
    expect(result).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"journal-corrupt","reason":"batches/stray"}\n',
    });
    expect(JSON.parse(result.out)).toMatchObject({
      complete: false,
      store: { reason: "journal-corrupt", status: "unavailable" },
    });
    const text = await runCli("/nonexistent", {}, ["status", "--root", pointed]);
    expect(text.out).toBe(
      "Status of every app\n" +
        "Store unavailable (journal-corrupt): questions and messages were not read\n",
    );
    // The reason keeps a store refusal's own code; only an unexpected failure is store-unreadable.
    expect(storeUnavailableReason(new StoreError("journal-corrupt"))).toBe("journal-corrupt");
    expect(storeUnavailableReason(new Error("EIO: i/o error"))).toBe("store-unreadable");
  });

  it("is complete and exits 0 in a root without a store yet", async () => {
    const root = buildFixture();
    rmSync(join(root, ".coordination-kit", "coordination"), { recursive: true });
    const result = await cli(root);
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({ complete: true, store: { status: "absent" } });
  });

  it("takes addresses and refuses a malformed or unknown one", async () => {
    expect(() => run(fixture, `${GAME}/*`)).toThrow(MALFORMED);
    expect((await cli(fixture, "Missing")).code).toBe(EXIT_USAGE);
    expect((await cli(fixture, GAME, KIT)).code).toBe(EXIT_OK);
    const unknown = await cli(fixture, "missing");
    expect(unknown).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(unknown.err).toBe('{"error":"address-unknown","reason":"missing"}\n');
  });

  it("names a sender elsewhere and a wake that did not arrive", () => {
    const report = run(fixture, TECH_CREW);
    const [message] = report.unread;
    const wake = { ...message!.wake, outcome: "refused", reason: "session-not-running" } as const;
    const from = "coordination-kit/workspace";
    const text = statusText({ ...report, unread: [{ ...message!, from, fromRoot: "/w", wake }] });
    expect(text).toContain(
      `- ${UNREAD} from unknown session in /w to ${TECH_CREW}, wake refused (session-not-running)\n`,
    );
  });

  it("prints plain lines with every question's options", async () => {
    const digest = await runCli("/nonexistent", {}, ["status", "--root", fixture]);
    expect(digest.code).toBe(EXIT_OK);
    expect(digest.out).toMatch(
      new RegExp(
        "^Status of every app\\n" +
          "1 pending question\\n" +
          `- exact-question of ${TECH_CREW}, pending, for sg-0001: Choose a revision\\n` +
          "    Option 1: First \\(First candidate\\.\\)\\n" +
          "    Option 2: Second\\n" +
          `    Holds back: ${GAME}:sg-0001\\n` +
          "1 unread message\\n" +
          `- ${UNREAD} from \\S+ to ${TECH_CREW}\\n$`,
      ),
    );
    // Options print for a question no Codex conversation opened.
    const report = run(fixture);
    const { codex, ...plain } = report.pendingQuestions[0]!;
    expect(codex).toBeDefined();
    expect(statusText({ ...report, pendingQuestions: [plain] })).toContain(
      "    Option 2: Second\n",
    );
    expect(statusText({ ...report, wakes: { paused: true } })).toContain("\nWakes are paused\n");
    expect((await cli(fixture, "nowhere")).code).toBe(EXIT_REFUSED);
    expect((await cli(fixture, "No/where")).code).toBe(EXIT_USAGE);
  });
});
