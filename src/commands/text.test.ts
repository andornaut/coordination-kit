// The text each command family prints by default. The JSON of the same commands is covered beside
// each command.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ART, COORDINATOR, GAME, storeFixture, TECH } from "../store/testStore.ts";
import { runCli, textAt } from "../testCli.ts";
import { commit, IDS, KIT, liveFixture, workFile } from "../work/testLive.ts";
import { initWorkspaceText } from "./setup/initText.ts";
import { WORK_INSTRUCTIONS } from "./workInstructions.ts";
import { closeText, listText, onlyProject } from "./workText.ts";

const TECH_ADDRESS = `${GAME}/tech`;
const ART_ADDRESS = `${GAME}/art`;
const STRANGER = "00000000-0000-4000-8000-0000000000e9";
const UUID = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/u;

function setup() {
  const { base, layout, root } = storeFixture();
  for (const { path } of Object.values(layout.config.projects)) {
    execFileSync("git", ["init", "-q", resolve(root, path)]);
  }
  const as = (env: NodeJS.ProcessEnv) =>
    textAt(root, base, { HOME: "/nonexistent/fixture", PATH: process.env.PATH, ...env });
  return {
    art: as({ CODEX_THREAD_ID: ART }),
    coordinator: as({ CLAUDE_CODE_SESSION_ID: COORDINATOR }),
    operator: as({}),
    root,
    stranger: as({ PI_SESSION_ID: STRANGER }),
    tech: as({ CLAUDE_CODE_SESSION_ID: TECH }),
  };
}

describe("text output", () => {
  it("says who gets a message, whether it woke them and what became of it", async () => {
    const { coordinator, tech } = setup();
    const send = ["msg", "send", "--to", TECH_ADDRESS, "--key", "k", "--body", "Go."];
    const sent = await coordinator(...send);
    const id = UUID.exec(sent)![0];
    const delivery =
      `Delivery: waits, because no session of ${TECH_ADDRESS} runs or has connected yet; ` +
      "the next one that does sees it\n";
    expect(sent).toBe(`Sent message ${id} to ${TECH_ADDRESS}\n${delivery}`);
    expect(await coordinator(...send)).toBe(
      `Already sent message ${id} to ${TECH_ADDRESS}\n${delivery}`,
    );
    expect(
      await coordinator("msg", "send", "--to", TECH_ADDRESS, "--fyi", "--body", "News."),
    ).toMatch(
      new RegExp(
        `\\nDelivery: for information only; ${TECH_ADDRESS} sees it when it next reads its messages\\n$`,
      ),
    );
    expect(await coordinator("msg", "show", id)).toContain(
      "\nWake: refused (session-not-running)\n",
    );
    await tech("msg", "list");
    expect(await coordinator("msg", "show", id)).toContain(
      `\nState: taken by ${TECH_ADDRESS} (claude)\nBody:\n`,
    );
    await tech("msg", "close", id);
    const history = await tech("msg", "history", TECH_ADDRESS);
    expect(history).toContain(`5 events in ${TECH_ADDRESS}\n`);
    expect(history).toContain(` game-coordinator (claude) sent ${id} to ${TECH_ADDRESS}\n`);
    expect(history).toContain(` ${TECH_ADDRESS} (claude) took ${id}, `);
    expect(history).toContain(` ${TECH_ADDRESS} (claude) closed ${id}\n`);
  });

  it("prints questions on lines that recorded text cannot break", async () => {
    const { art, coordinator, operator } = setup();
    expect(
      await art("question", "open", "q-1", "--title", "Pick\none?\u001b[2K", "--option", "A"),
    ).toBe(
      `Opened question q-1 of ${ART_ADDRESS}\nNext: question answer q-1 --text TEXT, with the user's exact reply\n`,
    );
    await coordinator("msg", "send", "--to", ART_ADDRESS, "--body", "Hi.");
    expect(await operator("question", "list")).toBe(
      `1 question in game-coordinator\n- q-1 of ${ART_ADDRESS}, pending: Pick one?\\x1b[2K\n    Option 1: A\n`,
    );
    const status = await operator("status");
    expect(status).toContain("Pick one?\\x1b[2K\n");
    expect(status).not.toContain(ART);
    const answered = await operator("question", "answer", "q-1", "--text", "A");
    expect(answered).toMatch(
      /^Recorded the answer to question q-1 of \S+\nDecision line for a work file:\n {4}- D<n> .*: A\n/u,
    );
    expect(answered).toContain(
      `\n2 messages for ${ART_ADDRESS} that no session has read: msg list\n`,
    );
    expect(await operator("question", "answer", "q-1", "--text", "A")).toMatch(
      /^Already recorded the answer to question q-1 of \S+\n/u,
    );
    await art("question", "open", "q-2", "--title", "Again?");
    expect(await operator("question", "cancel", "q-2", "--reason", "Moot")).toMatch(
      /^Cancelled question q-2 of \S+\n/u,
    );
    expect(await operator("question", "list", "--state", "cancelled")).toContain(
      "\n    Reason: Moot\n",
    );
  });

  it("prints memberships, roles, renames, wakes and the store without registry internals", async () => {
    const { coordinator, operator, root, stranger, tech } = setup();
    const rules =
      "\nFor agents:\n- Coordination Kit connects the agent sessions of this workspace through messages, " +
      "questions and\n  work items. Run each of its commands as " +
      `\`coordination-kit --workspace ${root} COMMAND\`,\n` +
      `  also from linked worktrees. \`help\` lists them.\n${WORK_INSTRUCTIONS}`;
    expect(await tech("session", "join")).toBe(
      `Already a member of ${TECH_ADDRESS} as its claude session, the lead\n${rules}`,
    );
    await coordinator("msg", "send", "--to", TECH_ADDRESS, "--body", "Go.");
    expect(await tech("session", "join")).toContain("\nWaiting: 1 message\nNext: msg list\n");
    expect(await stranger("session", "join", TECH_ADDRESS)).toBe(
      `Joined ${TECH_ADDRESS} as its pi session\nWaiting: 1 message\nNext: msg list\n${rules}`,
    );
    // Sessions of one role write to each other, and the reply names the session.
    await stranger("msg", "send", "--to", TECH_ADDRESS, "--harness", "claude", "--body", "Ready?");
    expect(await tech("msg", "list", "--peek")).toContain(
      `\nFrom: ${TECH_ADDRESS} (pi), verified\n` +
        `Reply: msg send --to ${TECH_ADDRESS} --harness pi --body TEXT\n`,
    );
    const roles = await operator("session", "list");
    expect(roles).toContain(`- ${TECH_ADDRESS}, default: claude (lead), pi\n`);
    expect(roles).not.toMatch(UUID);
    expect(await operator("wake", "pause")).toBe(
      "Wakes of game-coordinator are paused; messages are still stored\nNext: wake resume\n",
    );
    expect(await operator("status")).toMatch(/paused/u);
    expect(await operator("wake", "resume")).toBe(
      `Wakes of game-coordinator are on\n${TECH_ADDRESS} sees its messages when it next reads them\n`,
    );
    await tech("msg", "list");
    const config = join(root, "coordination-kit.json");
    const renamed = await operator("role", "rename", TECH_ADDRESS, `${GAME}/eng`);
    expect(renamed).toContain(`Renamed role ${TECH_ADDRESS} to ${GAME}/eng\n`);
    expect(renamed.endsWith(`\nNext: commit ${config}\n`)).toBe(true);
    expect(await tech("session", "remove")).toBe(
      `Removed the session ${GAME}/eng (claude)\nThe lead is ${GAME}/eng (pi)\n`,
    );
    // Of a session that left, the events hold only its key.
    expect(await operator("msg", "history", `${GAME}/eng`)).toContain(" archie-eng took ");
    expect(await operator("project", "remove", "art-kit")).toBe(
      `Removed project art-kit\nNext: commit ${config}\n`,
    );
    expect(await operator("store", "verify")).toMatch(
      /^Verified \d+ events of game-coordinator; the head is sequence \d+\n$/u,
    );
    await expect(operator("store", "prune", "--before", "yesterday")).rejects.toThrow(
      "--before needs an ISO date or timestamp with a timezone",
    );
    expect(await operator("store", "prune", "--before", "2026-01-01")).toMatch(
      /^Pruned the journal of game-coordinator from (\d+) to \1 events\n$/u,
    );
    expect(await operator("store", "prune")).toMatch(
      /^Pruned the journal of game-coordinator from \d+ to \d+ events\n$/u,
    );
  });

  it("prints one line per file of init and per problem of check", async () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "Item", "started") } });
    const env = { HOME: "/nonexistent/fixture", PATH: process.env.PATH };
    const text = textAt(fixture.root, fixture.kit, env);
    const created = await text("init");
    expect(created).toContain(`Kept ${join(fixture.root, "coordination-kit.json")}\n`);
    expect(created).toContain(`Updated ${join(fixture.kit, ".git/info/exclude")}\n`);
    expect(created).toMatch(/ {4}Run `\S.* session join PROJECT` and follow what it prints\.\n$/u);
    const checked = await runCli(fixture.kit, env, ["--workspace", fixture.root, "check", KIT]);
    expect(checked).toMatchObject({ code: 1, err: "" });
    // Each problem names its file as PROJECT:PATH; the count closes the report.
    expect(checked.out).toMatch(
      /(?:^|\n)error: sample-kit:docs\/work\/sk-0001\.md: status must be .* \(status-invalid\)\n/u,
    );
    expect(checked.out).toMatch(
      /\nwarning: sample-kit: the checkout has no Git remote.*\n1 problem, 1 warning in 1 work file\n$/u,
    );
    // Without work files the count stands alone.
    const empty = await runCli(fixture.root, env, [
      "--workspace",
      fixture.root,
      "check",
      "game-coordinator",
    ]);
    expect(empty.out).toMatch(
      /^Check of game-coordinator\n(?:.*\n)*(?:No problems|.*\d+ (?:problem|warning)s?)\n$/u,
    );
  });

  it("names each project and the store an incomplete work list could not read", () => {
    const project = (name: string, reason: string | null) => ({
      project: name,
      reason,
      status: reason === null ? "available" : "unavailable",
    });
    expect(
      listText(
        {
          projects: [project("sample-game", null), project("sample-kit", "project-path-missing")],
          complete: false,
          items: [],
          [onlyProject]: null,
          store: { reason: "journal-corrupt", status: "unavailable" },
          warnings: [],
        },
        () => undefined,
        { about: "hub", values: {} },
      ),
    ).toBe(
      "No work items in hub\n" +
        "Incomplete: could not read sample-kit (project-path-missing), the store (journal-corrupt)\n",
    );
  });

  it("prints each change of a work item and the next command", async () => {
    const parent = "sample-game/tech";
    const fixture = liveFixture({
      game: { "sg-0001": workFile("sg-0001", "Parent", "approved", { role: "tech" }) },
      kit: { "sk-0001": workFile("sk-0001", "An item", "approved") },
    });
    const work = (...argv: string[]) =>
      textAt(fixture.root, fixture.kit, {
        CLAUDE_CODE_SESSION_ID: IDS.kit,
        HOME: "/nonexistent/fixture",
        PATH: process.env.PATH,
      })("work", ...argv);
    const item = `${KIT}:sk-0001`;
    const hint = "Only this project's items; --all lists every project's\n";
    expect(await work("list")).toBe(`1 work item in ${KIT}\n- ${item} approved: An item\n${hint}`);
    const all = await work("list", "--all");
    expect(all).toMatch(
      /^2 work items in game-coordinator\n- sample-game:sg-0001 approved: Parent\n/u,
    );
    expect(all).not.toContain("Only this project's");
    // A search says what it searched for, so no match does not read as no open work.
    expect(await work("list", "Absent")).toBe(`No work items in ${KIT} matching "Absent"\n${hint}`);
    expect(await work("list", "An item")).toBe(
      `1 work item in ${KIT} matching "An item"\n- ${item} approved: An item\n${hint}`,
    );
    expect(await work("take", "sk-0001", "--parent", "sample-game:sg-0001")).toMatch(
      new RegExp(`^${KIT} \\(claude\\) has ${item}\\nNext: git -C \\S+ worktree add `),
    );
    expect(await work("take", "sk-0001")).toMatch(
      new RegExp(`^${KIT} \\(claude\\) already has ${item}\\n`),
    );
    expect(await work("block", "sk-0001", "--reason", "Waits", "--owner", parent)).toBe(
      `${item} is blocked: Waits\nSent ${parent} a message about it\nNext: work unblock ${item}\n`,
    );
    expect(await work("show", "sk-0001")).toBe(
      `${item}: An item\nWork file: ${join(fixture.kit, "docs/work/sk-0001.md")}, approved\nOwner: ${KIT}\n` +
        `State: blocked\nBlocked: Waits\nFor ${parent} to clear\nParent: sample-game:sg-0001\n` +
        `Session: ${KIT} (claude), which is stopped\n`,
    );
    const close =
      "Next: push status: done in docs/work/sk-0001.md on the default branch, " +
      `then work close ${item}\n`;
    expect(await work("unblock", "sk-0001")).toBe(`Unblocked ${item}\n${close}`);
    expect(await work("unblock", "sk-0001")).toBe(`${item} is not blocked\n${close}`);
    expect(await work("drop", "sk-0001")).toBe(`Dropped ${item}\n`);
    expect(await work("drop", "sk-0001")).toBe(`No session has ${item}\n`);
    expect(await work("new", "sk-0002", "--title", "New", "--scope", "Do it.")).toBe(
      `Wrote ${KIT}:sk-0002, proposed, to ${join(fixture.kit, "docs/work/sk-0002.md")}\n` +
        `Next: commit the file on the default branch, then work take ${KIT}:sk-0002\n`,
    );
    const sha = commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "An item", "done"),
    });
    const closed = `as done, released by commit ${sha.slice(0, 12)}\n`;
    expect(await work("close", "sk-0001")).toBe(
      `Closed ${item} ${closed}Sent ${parent} a message about it\n`,
    );
    expect(await work("close", "sk-0001")).toBe(`${item} is already closed\n`);
    expect(await work("show", "sk-0001")).toContain(`\nState: closed ${closed}`);
  });

  it.each([
    ["a".repeat(40), `its released commit ${"a".repeat(12)}`],
    [
      "b".repeat(40),
      `the later commit ${"b".repeat(12)}, as its released commit ${"a".repeat(12)} has no passing CI run,`,
    ],
  ])("names the commit whose CI keeps an item open: %s", (sha, where) => {
    const result = {
      project: "sample",
      ci: {
        runs: [
          { name: "build\nall", state: "failed" as const },
          { name: "lint", state: "passed" as const },
        ],
        sha,
        state: "failed" as const,
      },
      commit: "a".repeat(40),
      id: "s-0001",
      next: "work close sample:s-0001",
      owner: "sample",
      schema: 2 as const,
      sync: { code: "work-remote-unreachable", status: "pending" as const },
      workFile: { branch: "main", path: "docs/work/s-0001.md", status: "done" },
    };
    // What init skipped is a warning on stderr; stdout lists what it did.
    expect(
      initWorkspaceText({
        commit: [],
        configFile: "/w/coordination-kit.json",
        checkouts: [],
        join: "ck session join PROJECT",
        kit: null,
        unavailable: [{ project: "gone", reason: "project-path-missing" }],
      }),
    ).toEqual({
      err: "warning: gone: skipped: its checkout is unavailable (project-path-missing)\n",
      out:
        "Workspace w\nKept /w/coordination-kit.json\n" +
        "To let an agent that you opened yourself take part, tell it:\n" +
        "    Run `ck session join PROJECT` and follow what it prints.\n",
    });
    // Nothing was closed: the causes go to stderr, and stdout keeps what was recorded.
    expect(closeText(result)).toEqual({
      err:
        `error: sample:s-0001: stays open: CI on ${where} failed\n` +
        "error: sample:s-0001: CI run build all: failed\n",
      out:
        "Recorded here; the next work command shares it (work-remote-unreachable)\n" +
        "Next: work close sample:s-0001, once CI passes\n",
    });
    const ci = { runs: [{ name: "build", state: "cancelled" as const }], sha };
    expect(closeText({ ...result, ci: { ...ci, state: "cancelled" } })).toMatchObject({
      err:
        `error: sample:s-0001: stays open: CI on ${where} was cancelled\n` +
        "error: sample:s-0001: CI run build: cancelled\n",
    });
  });
});
