import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import { setWorkspaceWakePaused } from "../core/configuration/workspaceWake.ts";
import { CLAUDE_COORDINATOR, CLAUDE_TECH, CODEX_TECH, TEST_CONTEXT } from "../core/testFixtures.ts";
import type { SystemPorts } from "../launch/index.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { storeUnavailableReason } from "../status/sources.ts";
import { Store } from "../store/db.ts";
import { openQuestion } from "../store/decisions/questions.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { StoreError } from "../store/types.ts";
import { cliAt, runCli } from "../testCli.ts";
import { type Status, statusCommand } from "./status.ts";
import { STATUS_INSTRUCTIONS } from "./statusInstructions.ts";
import { statusText } from "./statusText.ts";

const GAME = "sample-game";
const KIT = "sample-kit";
const TECH_CREW = `${GAME}/tech`;
const UNREAD = "00000000-0000-4000-8000-000000000970";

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
 * The app checkouts are empty repositories; the root is one with its state
 * ignored, as the store requires.
 */
function buildFixture(): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "status-fixture-")));
  roots.push(base);
  const root = join(base, "root");
  for (const checkout of ["root", GAME, KIT]) {
    execFileSync("git", ["init", "-q", "--initial-branch=main", join(base, checkout)]);
  }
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
      harness: "codex",
      id: "exact-question",
      options: ["First", "Second"],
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

/** A file that exists, as the CLI that a session would start. */
const ENTRY = import.meta.filename;
/** Nothing runs, and no tmux server either. */
const IDLE: SystemPorts = { panes: () => [], processes: () => [] };
/** No Codex control socket, wherever the tests run. */
const ENV = { CODEX_CONTROL_SOCKET: "/nonexistent/control.sock", PATH: process.env.PATH };

/** Run the command with `system` in place of the machine. */
async function run(root: string, args: string[] = [], system = IDLE, format?: "text", env = {}) {
  let out = "";
  let err = "";
  const io = {
    cwd: root,
    entry: ENTRY,
    env: { ...ENV, HOME: root, ...env },
    err: (text: string) => (err += text),
    format: format ?? ("json" as const),
    out: (text: string) => (out += text),
  };
  const code = await statusCommand(system)(io, root, args);
  return { code, err, out };
}

async function report(root: string, ...addresses: string[]): Promise<Status> {
  return JSON.parse((await run(root, addresses)).out) as Status;
}

async function cli(root: string, ...args: string[]) {
  const { code, err, out } = await cliAt(root, "/nonexistent", ENV)("status", ...args);
  return { code, err, out };
}

const codes = ({ problems }: Status) => problems.map(({ code }) => code);

describe("status", () => {
  let fixture: string;

  beforeAll(() => {
    fixture = buildFixture();
  });

  it("reports each fact once under one schema", async () => {
    const status = await report(fixture);
    expect(Object.keys(status).sort()).toEqual([
      ...["addresses", "complete", "instructions", "next", "pendingQuestions", "problems"],
      ...["root", "runner", "schema", "sessions", "store", "unread", "wakes", "warnings", "work"],
    ]);
    expect(status).toMatchObject({
      addresses: [],
      runner: { status: "not configured" },
      schema: 6,
      store: { status: "available" },
      wakes: { paused: false },
    });
    expect(status.sessions.map(({ crew, harness, lead }) => [crew, harness, lead])).toEqual([
      ["game-coordinator", "claude", true],
      [`${GAME}/art`, "codex", true],
      [TECH_CREW, "claude", true],
    ]);
    expect(status.work.map(({ app }) => app)).toEqual(["game-coordinator", GAME, KIT]);
  });

  it("exits 1 only when a source could not be read, whatever it found", async () => {
    // No Codex app server runs, so what the session of art does is unknown.
    const { code, err, out } = await run(fixture);
    expect([code, err]).toEqual([EXIT_OK, ""]);
    const found = JSON.parse(out) as Status;
    expect([found.complete, codes(found)]).toEqual([true, []]);
    expect(found.warnings).toContainEqual(
      expect.objectContaining({ code: "codex-socket-unavailable" }),
    );
    expect(found.sessions).toContainEqual(
      expect.objectContaining({ crew: `${GAME}/art`, state: "unknown" }),
    );
    // One that is there and does not answer could not be read.
    const socket = join(fixture, ".coordination-kit", "silent.sock");
    writeFileSync(socket, "");
    const silent = await run(fixture, [], IDLE, undefined, { CODEX_CONTROL_SOCKET: socket });
    expect(silent).toMatchObject({ code: EXIT_INVALID, err: "" });
    const unread = JSON.parse(silent.out) as Status;
    expect([unread.complete, codes(unread)]).toEqual([false, ["codex-socket-unavailable"]]);
  });

  it("reports what the other sources say when the panes or an app cannot be read", async () => {
    const root = buildFixture();
    rmSync(join(root, "..", KIT), { recursive: true });
    const broken: SystemPorts = {
      ...IDLE,
      panes: () => {
        throw new Error("no answer");
      },
    };
    const { code, out } = await run(root, [TECH_CREW, KIT], broken);
    const status = JSON.parse(out) as Status;
    expect([code, status.complete]).toEqual([EXIT_INVALID, false]);
    expect(status.problems).toEqual([
      { code: "tmux-unavailable", message: "no answer", subject: "tmux" },
      {
        code: "work-unavailable",
        message: "its work could not be read: app-path-missing",
        subject: KIT,
      },
    ]);
    // Its conversation does not exist, so it does not run.
    expect(status.sessions).toMatchObject([{ name: "sample-tech", state: "stopped" }]);
    expect(status.unread).toHaveLength(1);
  });

  it("knows neither the runner nor what is live when the launch layer fails", async () => {
    const invalid = { CODEX_CONTROL_SOCKET: "relative.sock" };
    const { code, out } = await run(fixture, [TECH_CREW], IDLE, undefined, invalid);
    const status = JSON.parse(out) as Status;
    expect([code, codes(status)]).toEqual([EXIT_INVALID, ["session-panes-unavailable"]]);
    expect(status).toMatchObject({
      runner: { status: "unavailable" },
      sessions: [{ name: "sample-tech", state: "stopped" }],
      unread: [{ id: UNREAD }],
      work: [{ app: GAME, live: null }],
    });
  });

  it("names the command that starts what is stopped, else the one that resumes the wakes", async () => {
    const root = buildFixture();
    const start = `node ${ENTRY} --root ${root} crew start`;
    expect((await report(root)).next).toEqual([start]);
    expect((await report(root, TECH_CREW)).next).toEqual([`${start} ${TECH_CREW}`]);
    expect((await report(root, KIT)).next).toEqual([]);
    await setWorkspaceWakePaused(loadLayout(root), true);
    const paused = await report(root, KIT);
    expect(paused.wakes).toEqual({ paused: true });
    expect(paused.next).toEqual([`node ${ENTRY} --root ${root} wake resume`]);
    expect((await report(root)).next).toEqual([start]);
  });

  it("prints how an agent reports it without reading anything", async () => {
    const text = await runCli("/nonexistent", {}, ["status", "--instructions"]);
    expect(text).toMatchObject({ code: EXIT_OK, out: STATUS_INSTRUCTIONS });
    expect(STATUS_INSTRUCTIONS).toMatch(/one table: Work, State, Next step/u);
    expect((await cli("/nonexistent", "--instructions")).out).toBe(
      `${JSON.stringify({ schema: 1, instructions: STATUS_INSTRUCTIONS })}\n`,
    );
    expect((await cli(fixture, KIT, "--instructions")).code).toBe(EXIT_USAGE);
  });

  it("scopes the store sections by address", async () => {
    const tech = await report(fixture, TECH_CREW);
    expect(tech.addresses).toEqual([TECH_CREW]);
    expect(tech.pendingQuestions).toMatchObject([{ id: "exact-question", work: "sg-0001" }]);
    expect(tech.unread).toMatchObject([
      { id: UNREAD, to: TECH_CREW, wake: { outcome: "unknown" } },
    ]);
    const kit = await report(fixture, KIT);
    expect([kit.pendingQuestions, kit.unread]).toEqual([[], []]);
    // Several addresses select the crews of each.
    const both = await report(fixture, KIT, TECH_CREW);
    expect(both.pendingQuestions).toEqual(tech.pendingQuestions);
    expect(both.unread).toEqual(tech.unread);
  });

  it("prints what it knows when the store is unavailable", async () => {
    const pointed = buildFixture();
    // A file that is no batch makes the journal unreadable.
    const batches = join(pointed, ".coordination-kit", "coordination", "journal", "batches");
    writeFileSync(join(batches, "stray"), "");
    const { code, err, out } = await run(pointed, [TECH_CREW]);
    expect([code, err]).toEqual([EXIT_INVALID, ""]);
    expect(JSON.parse(out)).toMatchObject({
      complete: false,
      pendingQuestions: null,
      problems: [{ code: "store-unavailable", subject: "store" }],
      sessions: [{ name: "sample-tech" }],
      store: { reason: "journal-corrupt", status: "unavailable" },
      unread: null,
    });
    const text = await run(pointed, [TECH_CREW], IDLE, "text");
    expect(text.out).toContain("\nPending questions and unread messages: unknown\n");
    expect(text.out).toContain(
      "\nerror: store: could not be read: journal-corrupt (store-unavailable)\n",
    );
    // The reason keeps a store refusal's own code; only an unexpected failure is store-unreadable.
    expect(storeUnavailableReason(new StoreError("journal-corrupt"))).toBe("journal-corrupt");
    expect(storeUnavailableReason(new Error("EIO: i/o error"))).toBe("store-unreadable");
  });

  it("is complete and exits 0 in a root without a store yet", async () => {
    const root = buildFixture();
    rmSync(join(root, ".coordination-kit", "coordination"), { recursive: true });
    const result = await run(root, [TECH_CREW]);
    expect(result).toMatchObject({ code: EXIT_OK, err: "" });
    expect(JSON.parse(result.out)).toMatchObject({
      complete: true,
      pendingQuestions: [],
      store: { status: "absent" },
    });
  });

  it("takes addresses and refuses a malformed or unknown one", async () => {
    expect((await cli(fixture, `${GAME}/*`)).code).toBe(EXIT_USAGE);
    expect((await cli(fixture, "Missing")).code).toBe(EXIT_USAGE);
    expect((await cli(fixture, TECH_CREW, KIT)).code).toBe(EXIT_OK);
    const unknown = await cli(fixture, "missing");
    expect(unknown).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(unknown.err).toBe('{"error":"address-unknown","reason":"missing"}\n');
  });

  it("names a sender elsewhere and a wake that did not arrive", async () => {
    const status = await report(fixture, TECH_CREW);
    const [message] = status.unread!;
    const wake = { ...message!.wake, outcome: "refused", reason: "session-not-running" } as const;
    const from = "coordination-kit/workspace";
    const text = statusText({ ...status, unread: [{ ...message!, from, fromRoot: "/w", wake }] });
    expect(text).toContain(
      `- ${UNREAD} from unknown session in /w to ${TECH_CREW}, wake refused (session-not-running)\n`,
    );
  });

  it("prints what waits, the sessions, the work and the next command as lines", async () => {
    const { code, out } = await run(fixture, [TECH_CREW], IDLE, "text");
    expect(code).toBe(EXIT_OK);
    const kit = `node ${ENTRY} --root ${fixture}`;
    expect(out.replace(/ from \S+ to /u, " from SENDER to ").split("\n")).toEqual([
      `Status of ${TECH_CREW}`,
      "1 pending question",
      `- exact-question of ${TECH_CREW}, pending, for sg-0001: Choose a revision`,
      "    Option 1: First",
      "    Option 2: Second",
      "1 unread message",
      `- ${UNREAD} from SENDER to ${TECH_CREW}`,
      "Sessions:",
      `- sample-tech (claude, ${TECH_CREW}, lead): stopped`,
      "Work:",
      `- ${GAME}: nothing deployed or tagged`,
      "Next:",
      `  ${kit} crew start ${TECH_CREW}`,
      "warning: sample-tech: its harness has no such conversation (conversation-missing)",
      "1 warning",
      "",
      "For agents:",
      `To report this to the user, run ${kit} status --instructions`,
      "",
    ]);
  });

  it("prints the runner, the live sessions and the work of an app, with at most ten commits", async () => {
    const status = await report(fixture, KIT);
    const facts = { conversation: CLAUDE_TECH, crew: KIT, harness: "claude", name: KIT } as const;
    const branch = { at: "2026-12-25T11:00:00Z", worktree: null };
    const text = statusText({
      ...status,
      problems: [{ code: "delivery-unavailable", message: "no answer", subject: "delivery-kit" }],
      runner: { reason: "no answer", status: "unavailable" },
      sessions: [
        { ...facts, lead: true, pane: "%5", state: "live", waitsForAnswer: true },
        { ...facts, lead: false, name: "kit-2", reason: "It runs elsewhere", state: "live" },
        { ...facts, lead: false, name: "kit-3", reason: "A prompt waits", state: "blocked" },
      ],
      wakes: { paused: true },
      work: [
        {
          app: KIT,
          branches: [
            { ...branch, ahead: true, branch: "sk-0002", subject: "Draw less" },
            { ...branch, ahead: false, branch: "sk-0003", subject: "Old" },
          ],
          delivery: {
            ci: null,
            deployment: null,
            mode: "scheduled",
            next: "2026-12-26T00:00:00Z",
            pushed: null,
            state: "paused",
          },
          items: [
            { blocked: true, id: "sk-0002", milestone: "ready", session: KIT, title: "Faster" },
            { blocked: null, id: "sk-0004", milestone: null, session: null, title: null },
          ],
          live: { at: "2026-12-25T10:00:00Z", commit: "c".repeat(40), tag: "v1" },
          shipsNext: Array.from({ length: 12 }, (_, index) => `Change ${index}`),
        },
        {
          app: "eve",
          branches: null,
          delivery: null,
          items: null,
          live: null,
          shipsNext: null,
        },
      ],
    });
    expect(text.split("\n").slice(0, -4)).toEqual([
      `Status of ${KIT}`,
      "Wakes are paused",
      "No pending questions",
      "No unread messages",
      "Sessions:",
      `- ${KIT} (claude, lead, pane %5): live, waits for the user's answer`,
      `- kit-2 (claude, ${KIT}): live (It runs elsewhere)`,
      `- kit-3 (claude, ${KIT}): blocked`,
      "Delivery runner: unknown",
      "Work:",
      `- ${KIT}: live v1, 2026-12-25T10:00:00Z`,
      "    Ships next: 12 commits",
      ...Array.from({ length: 10 }, (_, index) => `      Change ${index}`),
      "      and 2 more",
      "    Next delivery: 2026-12-26T00:00:00Z",
      "    Delivery is paused",
      "    Branch sk-0002: 2026-12-25T11:00:00Z, Draw less",
      "    Branch sk-0003: no commit yet",
      `    Item sk-0002 (ready, blocked, ${KIT}): Faster`,
      "    Item sk-0004 (progress unknown)",
      "- eve: what is live is unknown",
      "    Branches: unknown",
      "    Items: unknown",
      "error: delivery-kit: no answer (delivery-unavailable)",
      "1 problem",
    ]);
  });
});
