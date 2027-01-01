import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import { ARCHIVE_RECORD, writeRecords } from "../adapters/claude/testFixture.ts";
import { connectControl } from "../adapters/codex/rpc.ts";
import { EXIT_INVALID, EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../core/cli/io.ts";
import { loadLayout } from "../core/configuration/layout.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../core/configuration/workspaceWake.ts";
import { CLAUDE_COORDINATOR, CLAUDE_TECH, CODEX_TECH, TEST_CONTEXT } from "../core/testFixtures.ts";
import type { SystemPorts } from "../launch/index.ts";
import { withWorkspaceLifecycle } from "../launch/sessions/workspaceLifecycle.ts";
import { fakePiRoam } from "../launch/testing/piRoam.ts";
import { workspaceLayout } from "../launch/workspace.ts";
import { readRegistry } from "../registry/store.ts";
import { registerSessions } from "../registry/testRegistry.ts";
import { storeUnavailableReason } from "../status/sources.ts";
import { Store } from "../store/db.ts";
import { openQuestion } from "../store/decisions/questions.ts";
import { sendMessage } from "../store/messages/messages.ts";
import { StoreError } from "../store/types.ts";
import { cliAt } from "../testCli.ts";
import { sessionCheck } from "./sessionCheck.ts";
import { sessionLookup } from "./sessionLookup.ts";
import { type Status, statusCommand } from "./status.ts";
import { statusText } from "./statusText.ts";
import { resumeWakes } from "./wake.ts";

vi.mock("../adapters/codex/rpc.ts", async (original) => {
  const actual = await original<typeof import("../adapters/codex/rpc.ts")>();
  return { ...actual, connectControl: vi.fn(actual.connectControl) };
});

const GAME = "sample-game";
const KIT = "sample-kit";
const TECH_ADDRESS = `${GAME}/tech`;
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
 * The project checkouts are empty repositories; the root is one with its state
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
      projects: {
        [GAME]: {
          defaultRole: "tech",
          name: "Sample",
          short: "sample",
          path: `../${GAME}`,
          roles: ["art", "gameplay", "tech"],
        },
        "game-coordinator": { path: ".", short: "coord" },
        [KIT]: { path: `../${KIT}`, short: "kit" },
      },
      schema: 4,
    })}\n`,
  );
  const layout = loadLayout(root);
  registerSessions(layout, [
    { conversation: CLAUDE_COORDINATOR, address: "game-coordinator" },
    { conversation: CODEX_TECH, address: `${GAME}/art`, harness: "codex" },
    { conversation: CLAUDE_TECH, address: `${GAME}/tech` },
  ]);

  const store = Store.forLayout(TEST_CONTEXT, layout);
  const importer = { conversation: null, address: "game-coordinator" };
  openQuestion(
    store,
    { conversation: CODEX_TECH, address: TECH_ADDRESS },
    {
      harness: "codex",
      id: "exact-question",
      options: ["First", "Second"],
      text: "Choose a revision",
      work: "sg-0001",
    },
  );
  sendMessage(store, importer, {
    body: "Unread status fixture.",
    id: UNREAD,
    to: TECH_ADDRESS,
  });
  const holder = { conversation: CLAUDE_TECH, address: TECH_ADDRESS };
  store.append({
    actor: holder,
    key: "hold.set:exact-hold",
    kind: "hold.set",
    payload: {
      address: TECH_ADDRESS,
      id: "exact-hold",
      reason: "Waiting for a check",
      scope: "role",
    },
  });
  store.append({
    actor: holder,
    key: "hold.set:open-hold",
    kind: "hold.set",
    payload: { address: TECH_ADDRESS, id: "open-hold", reason: "Paused", scope: `project:${GAME}` },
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

/** Give the user a configuration that cannot be read, so that the launch layer fails. */
function breakUserConfig(): void {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "status-config-")));
  roots.push(home);
  mkdirSync(join(home, "coordination-kit"));
  writeFileSync(join(home, "coordination-kit", "config.json"), "{");
  vi.stubEnv("XDG_CONFIG_HOME", home);
  onTestFinished(() => void vi.unstubAllEnvs());
}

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

const ASKED = { about: KIT, values: {} };

describe("status", () => {
  let fixture: string;

  beforeAll(() => {
    fixture = buildFixture();
  });

  it("reports each fact once under one schema", async () => {
    const status = await report(fixture);
    expect(Object.keys(status).sort()).toEqual([
      ...[
        "addresses",
        "changing",
        "complete",
        "instructions",
        "next",
        "pendingQuestions",
        "problems",
      ],
      ...[
        "rolesWithoutSession",
        "runner",
        "schema",
        "sessions",
        "store",
        "unread",
        "wakes",
        "warnings",
        "work",
      ],
    ]);
    expect(status).toMatchObject({
      addresses: [],
      changing: false,
      runner: null,
      schema: 11,
      store: { status: "available" },
      wakes: { paused: false },
    });
    expect(status.sessions.map(({ address, harness, lead }) => [address, harness, lead])).toEqual([
      ["game-coordinator", "claude", true],
      [`${GAME}/art`, "codex", true],
      [TECH_ADDRESS, "claude", true],
    ]);
    expect(status.work.map(({ project }) => project)).toEqual(["game-coordinator", GAME, KIT]);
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
      expect.objectContaining({ address: `${GAME}/art`, state: "unknown" }),
    );
    // One that is there and does not answer could not be read.
    const socket = join(fixture, ".coordination-kit", "silent.sock");
    writeFileSync(socket, "");
    const silent = await run(fixture, [], IDLE, undefined, { CODEX_CONTROL_SOCKET: socket });
    expect(silent).toMatchObject({ code: EXIT_INVALID, err: "" });
    const unread = JSON.parse(silent.out) as Status;
    expect([unread.complete, codes(unread)]).toEqual([false, ["codex-socket-unavailable"]]);

    const directory = join(fixture, ".coordination-kit", "unreadable-codex");
    mkdirSync(directory);
    const blocked = join(directory, "control.sock");
    writeFileSync(blocked, "");
    chmodSync(directory, 0o000);
    try {
      const result = await run(fixture, [], IDLE, undefined, {
        CODEX_CONTROL_SOCKET: blocked,
      });
      expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
      const status = JSON.parse(result.out) as Status;
      expect(status.complete).toBe(false);
      expect(codes(status)).toContain("codex-socket-unavailable");
      expect(status.warnings).not.toContainEqual(
        expect.objectContaining({ code: "codex-socket-unavailable" }),
      );
    } finally {
      chmodSync(directory, 0o700);
    }
  });

  it("reports what the other sources say when the panes or a project cannot be read", async () => {
    const root = buildFixture();
    rmSync(join(root, "..", KIT), { recursive: true });
    const broken: SystemPorts = {
      ...IDLE,
      panes: () => {
        throw new Error("no answer");
      },
    };
    const { code, out } = await run(root, [TECH_ADDRESS, KIT], broken);
    const status = JSON.parse(out) as Status;
    expect([code, status.complete]).toEqual([EXIT_INVALID, false]);
    expect(status.problems).toEqual([
      { code: "tmux-unavailable", message: "no answer", subject: "tmux" },
      {
        code: "work-unavailable",
        message: "its work could not be read: project-path-missing",
        subject: KIT,
      },
    ]);
    // Its conversation does not exist, so it does not run.
    expect(status.sessions).toMatchObject([{ name: "sample-tech", state: "stopped" }]);
    expect(status.unread).toHaveLength(1);
  });

  it("knows neither the runner nor what is live when the launch layer fails", async () => {
    breakUserConfig();
    const { code, out } = await run(fixture, [TECH_ADDRESS]);
    const status = JSON.parse(out) as Status;
    expect([code, codes(status)]).toEqual([EXIT_INVALID, ["session-panes-unavailable"]]);
    expect(status).toMatchObject({
      runner: { running: null },
      sessions: [{ name: "sample-tech", state: "stopped" }],
      unread: [{ id: UNREAD }],
      work: [{ project: GAME, live: null }],
    });
  });

  it("shows no one-off task as a lead when the launch layer fails", async () => {
    const root = buildFixture();
    const address = `${TECH_ADDRESS}/task-1`;
    registerSessions(loadLayout(root), [
      { address, conversation: "00000000-0000-4000-8000-0000000000fa" },
    ]);
    breakUserConfig();
    const { out } = await run(root, [TECH_ADDRESS]);
    expect((JSON.parse(out) as Status).sessions).toMatchObject([
      { address: TECH_ADDRESS, lead: true },
      { address, lead: false },
    ]);
  });

  it("names the command that starts what is stopped, else the one that resumes the wakes", async () => {
    const root = buildFixture();
    const start = `node ${ENTRY} --workspace ${root} session start`;
    expect((await report(root)).next).toEqual([start]);
    expect((await report(root, TECH_ADDRESS)).next).toEqual([`${start} ${TECH_ADDRESS}`]);
    expect((await report(root, KIT)).next).toEqual([]);
    await setWorkspaceWakePaused(loadLayout(root), true);
    const paused = await report(root, KIT);
    expect(paused.wakes).toEqual({ paused: true });
    expect(paused.next).toEqual([`node ${ENTRY} --workspace ${root} wake resume`]);
    expect((await report(root)).next).toEqual([start]);
  });

  it("says that a command changes sessions, and names no command that it may run itself", async () => {
    const root = buildFixture();
    await setWorkspaceWakePaused(loadLayout(root), true);
    const { out } = await withWorkspaceLifecycle(workspaceLayout({ root }), () =>
      run(root, [], IDLE, "text"),
    );
    expect(out).toContain("\nA command that changes sessions, such as a restart, is at work. ");
    expect(out).not.toContain("\nNext:\n");
  });

  it("names the roles without a session, and starts one only in a workspace without any", async () => {
    const root = buildFixture();
    const without = [`${GAME}/gameplay`, KIT];
    expect((await report(root)).rolesWithoutSession).toEqual(without);
    rmSync(loadLayout(root).registryFile);
    const empty = await report(root, GAME);
    expect(empty.rolesWithoutSession).toEqual([`${GAME}/art`, `${GAME}/gameplay`, TECH_ADDRESS]);
    expect(empty.next).toEqual([
      `node ${ENTRY} --workspace ${root} session start --harness HARNESS`,
    ]);
  });

  it("shows an archived session and starts it only by its address", async () => {
    const root = buildFixture();
    for (const conversation of [CLAUDE_COORDINATOR, CLAUDE_TECH]) {
      writeRecords(join(root, ".claude", "projects", "project"), conversation, [ARCHIVE_RECORD]);
    }
    const { out } = await run(root, [TECH_ADDRESS], IDLE, "text");
    expect(out).toContain(
      `- ${TECH_ADDRESS} (claude, lead): stopped, archived in the Claude app\n`,
    );
    expect(out).not.toContain("session start");
  });

  it("replaces a Codex session whose conversation is missing instead of starting it", async () => {
    const root = buildFixture();
    const socket = join(root, ".coordination-kit", "control.sock");
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(socket, resolve);
    });
    vi.mocked(connectControl).mockResolvedValue({
      call: (method) =>
        Promise.resolve(
          method === "thread/loaded/list" ? { data: [], nextCursor: null } : { thread: null },
        ),
      close: () => undefined,
    });
    try {
      const { out } = await run(root, [], IDLE, undefined, { CODEX_CONTROL_SOCKET: socket });
      const kit = `node ${ENTRY} --workspace ${root} session`;
      expect((JSON.parse(out) as Status).next).toEqual([
        `${kit} remove ${GAME}/art --harness codex`,
        `${kit} start ${GAME}/art --harness codex`,
        `${kit} start`,
      ]);
    } finally {
      vi.mocked(connectControl).mockReset();
      server.close();
    }
  });

  it("replaces a Pi Roam session that its server no longer has", async () => {
    const root = buildFixture();
    const conversation = "01900000-0000-7000-8000-0000000000f1";
    registerSessions(loadLayout(root), [
      { address: `${GAME}/gameplay`, conversation, harness: "pi-roam" },
    ]);
    const { piRoam } = fakePiRoam();
    const { out } = await run(root, [`${GAME}/gameplay`], { ...IDLE, piRoam });
    const kit = `node ${ENTRY} --workspace ${root} session`;
    expect((JSON.parse(out) as Status).next).toEqual([
      `${kit} remove ${GAME}/gameplay --harness pi-roam`,
      `${kit} start ${GAME}/gameplay --harness pi-roam`,
    ]);
  });

  it("scopes the store sections by address", async () => {
    const tech = await report(fixture, TECH_ADDRESS);
    expect(tech.addresses).toEqual([TECH_ADDRESS]);
    expect(tech.pendingQuestions).toMatchObject([{ id: "exact-question", work: "sg-0001" }]);
    expect(tech.unread).toMatchObject([
      { id: UNREAD, to: TECH_ADDRESS, wake: { outcome: "unknown" } },
    ]);
    const kit = await report(fixture, KIT);
    expect([kit.pendingQuestions, kit.unread]).toEqual([[], []]);
    // Several addresses select the roles of each.
    const both = await report(fixture, KIT, TECH_ADDRESS);
    expect(both.pendingQuestions).toEqual(tech.pendingQuestions);
    expect(both.unread).toEqual(tech.unread);
  });

  it("prints what it knows when the store is unavailable", async () => {
    const pointed = buildFixture();
    // A file that is no batch makes the journal unreadable.
    const batches = join(pointed, ".coordination-kit", "coordination", "journal", "batches");
    writeFileSync(join(batches, "stray"), "");
    const { code, err, out } = await run(pointed, [TECH_ADDRESS]);
    expect([code, err]).toEqual([EXIT_INVALID, ""]);
    expect(JSON.parse(out)).toMatchObject({
      complete: false,
      pendingQuestions: null,
      problems: [{ code: "store-unavailable", subject: "store" }],
      sessions: [{ name: "sample-tech" }],
      store: { reason: "journal-corrupt", status: "unavailable" },
      unread: null,
    });
    const text = await run(pointed, [TECH_ADDRESS], IDLE, "text");
    expect(text.out).toContain("\nPending questions and unread messages: unknown\n");
    expect(text.out).toContain(
      "\nerror: store: could not be read: journal-corrupt (store-unavailable)\n",
    );
    // The reason keeps a store refusal's own code; only an unexpected failure is store-unreadable.
    expect(storeUnavailableReason(new StoreError("journal-corrupt"))).toBe("journal-corrupt");
    expect(storeUnavailableReason(new Error("EIO: i/o error"))).toBe("store-unreadable");
  });

  it("keeps store permission failures unavailable to status, session checks and wake resume", async () => {
    const root = buildFixture();
    const layout = loadLayout(root);
    const path = join(root, ".coordination-kit", "coordination");
    await setWorkspaceWakePaused(layout, true);
    chmodSync(path, 0o000);
    try {
      const result = await run(root, [TECH_ADDRESS]);
      expect(result).toMatchObject({ code: EXIT_INVALID, err: "" });
      const status = JSON.parse(result.out) as Status;
      expect(status).toMatchObject({
        complete: false,
        pendingQuestions: null,
        store: { reason: "store-unreadable", status: "unavailable" },
        unread: null,
      });
      expect(codes(status)).toContain("store-unavailable");
      const failure = expect.objectContaining({ code: "EACCES" });
      await expect(sessionCheck(ENV, layout, readRegistry(layout), [])).rejects.toThrow(failure);
      await expect(resumeWakes({ ...TEST_CONTEXT, env: ENV, layout })).rejects.toThrow(failure);
      expect(workspaceWakePaused(layout)).toBe(true);
    } finally {
      chmodSync(path, 0o700);
    }
  });

  it("is complete and exits 0 in a root without a store yet", async () => {
    const root = buildFixture();
    rmSync(join(root, ".coordination-kit", "coordination"), { recursive: true });
    const result = await run(root, [TECH_ADDRESS]);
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
    expect((await cli(fixture, TECH_ADDRESS, KIT)).code).toBe(EXIT_OK);
    const unknown = await cli(fixture, "missing");
    expect(unknown).toMatchObject({ code: EXIT_REFUSED, out: "" });
    expect(unknown.err).toBe(
      '{"error":"address-unknown","reason":"there is no project missing; session list prints the addresses"}\n',
    );
  });

  it("names a sender elsewhere and a wake that did not arrive", async () => {
    const status = await report(fixture, TECH_ADDRESS);
    const [message] = status.unread!;
    const wake = { ...message!.wake, outcome: "refused", reason: "session-not-running" } as const;
    const from = "coordination-kit/workspace";
    const unread = [{ ...message!, from, fromRoot: "/w", wake }];
    const text = statusText({ ...status, unread }, sessionLookup(fixture), ASKED);
    // A reason that a problem gives is not repeated in the line of the session.
    const [first] = status.sessions;
    const problem = { code: "pi-roam-unavailable", message: "server down", subject: "x" };
    const once = statusText(
      {
        ...status,
        problems: [problem],
        sessions: [{ ...first!, reason: "server down", state: "unknown" }],
      },
      sessionLookup(fixture),
      ASKED,
    );
    expect(once.split("server down")).toHaveLength(2);
    expect(text).toContain(
      `- ${UNREAD} from session without a known role in /w to ${TECH_ADDRESS}, wake refused (session-not-running)\n`,
    );
  });

  it("prints what waits, the sessions, the work and the next command as lines", async () => {
    const { code, out } = await run(fixture, [TECH_ADDRESS], IDLE, "text");
    expect(code).toBe(EXIT_OK);
    const kit = `node ${ENTRY} --workspace ${fixture}`;
    expect(out.replace(/ from \S+ to /u, " from SENDER to ").split("\n")).toEqual([
      `Status of ${TECH_ADDRESS}`,
      "1 pending question",
      `- exact-question of ${TECH_ADDRESS}, pending, for sg-0001: Choose a revision`,
      "    Option 1: First",
      "    Option 2: Second",
      "1 unread message",
      `- ${UNREAD} from SENDER to ${TECH_ADDRESS}`,
      "Sessions:",
      `- ${TECH_ADDRESS} (claude, lead): stopped`,
      "Work:",
      `- ${GAME}: nothing deployed or tagged`,
      "Next:",
      `  ${kit} session start ${TECH_ADDRESS}`,
      `warning: ${TECH_ADDRESS} (claude): its harness has no such conversation (conversation-missing)`,
      "1 warning",
      "",
      "For agents:",
      `To report this to the user, run ${kit} instructions show status`,
      "",
    ]);
  });

  it("prints the runner, the live sessions and the work of a project, with at most ten commits", async () => {
    const status = await report(fixture, KIT);
    const facts = {
      conversation: CLAUDE_TECH,
      address: KIT,
      harness: "claude",
      name: KIT,
    } as const;
    const branch = { at: "2026-12-25T11:00:00Z", worktree: null };
    const shown: Status = {
      ...status,
      problems: [{ code: "delivery-unavailable", message: "no answer", subject: "delivery-kit" }],
      runner: { reason: "no answer", running: null },
      sessions: [
        { ...facts, lead: true, pane: "%5", state: "live", waitsForAnswer: true },
        {
          ...facts,
          lead: false,
          harness: "codex",
          name: "kit-2",
          reason: "It runs elsewhere",
          state: "live",
        },
        {
          ...facts,
          lead: false,
          harness: "vibe",
          name: "kit-3",
          reason: "A prompt waits",
          state: "blocked",
        },
      ],
      wakes: { paused: true },
      work: [
        {
          project: KIT,
          branches: [
            { ...branch, ahead: true, branch: "sk-0002", subject: "Draw less" },
            { ...branch, ahead: false, branch: "sk-0003", subject: "Old" },
          ],
          delivery: {
            ci: null,
            deployment: "skipped",
            gateFailed: false,
            mode: "scheduled",
            next: "2026-12-26T00:00:00Z",
            pushed: null,
            state: "paused",
          },
          items: [
            {
              blocked: true,
              id: "sk-0002",
              milestone: "in-progress",
              plan: "written",
              pr: { number: 42, state: "draft" },
              review: "changes-required",
              session: KIT,
              title: "Faster",
            },
            {
              blocked: null,
              id: "sk-0004",
              milestone: null,
              plan: "missing",
              pr: null,
              review: null,
              session: null,
              title: null,
            },
          ],
          live: { at: "2026-12-25T10:00:00Z", commit: "c".repeat(40), tag: "v1" },
          notLive: ["Describe the map"],
          shipsNext: Array.from({ length: 12 }, (_, index) => `Change ${index}`),
        },
        {
          project: "eve",
          branches: null,
          delivery: {
            ci: "timeout",
            deployment: "failure",
            gateFailed: true,
            mode: "one-off",
            next: null,
            pushed: "d".repeat(40),
            state: null,
          },
          items: null,
          live: null,
          notLive: null,
          shipsNext: null,
        },
      ],
    };
    const text = statusText(shown, sessionLookup(fixture), ASKED);
    expect(text.split("\n").slice(0, -4)).toEqual([
      `Status of ${KIT}`,
      "Wakes are paused",
      "No pending questions",
      "No unread messages",
      "Sessions:",
      `- ${KIT} (claude, lead, pane %5): live, waits for the user's answer`,
      `- ${KIT} (codex): live (It runs elsewhere)`,
      `- ${KIT} (vibe): blocked`,
      `- ${KIT}: no session`,
      "Delivery runner: unknown",
      "Work:",
      `- ${KIT}: live v1, 2026-12-25T10:00:00Z`,
      "    Pushed, not live: 1 commit, deployment skipped",
      "      Describe the map",
      "    Ships next: 12 commits",
      ...Array.from({ length: 10 }, (_, index) => `      Change ${index}`),
      "      and 2 more",
      "    Next delivery: 2026-12-26T00:00:00Z",
      "    Delivery is paused",
      "    Branch sk-0002: 2026-12-25T11:00:00Z, Draw less",
      "    Branch sk-0003: no commit yet",
      "    Item sample-kit:sk-0002 (in-progress, blocked, plan waits for the user's approval, " +
        `review requires changes, PR #42 is a draft, ${KIT}): Faster`,
      "    Item sample-kit:sk-0004 (progress unknown, needs a plan)",
      "- eve: what is live is unknown",
      "    Last push dddddddddddd: CI timeout, deployment failure",
      "    The gate failed for the local HEAD: merge a fix, or gate it again with delivery-kit delivery ship",
      "    Branches: unknown",
      "    Items: unknown",
      "error: delivery-kit: no answer (delivery-unavailable)",
      "1 problem",
    ]);
  });
});
