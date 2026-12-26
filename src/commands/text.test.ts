// The text each command family prints by default. The JSON of the same commands is covered beside
// each command.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { ART, COORDINATOR, GAME, storeFixture, TECH } from "../store/testStore.ts";
import { runCli, textAt } from "../testCli.ts";
import { commit, IDS, KIT, liveFixture, workFile } from "../work/testLive.ts";
import { JOIN_INSTRUCTIONS } from "./joinInstructions.ts";
import { initWorkspaceText } from "./project/initText.ts";
import { closeText, listText, otherApps } from "./workText.ts";

const TECH_CREW = `${GAME}/tech`;
const ART_CREW = `${GAME}/art`;
const STRANGER = "00000000-0000-4000-8000-0000000000e9";
const UUID = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/u;

function setup() {
  const { base, layout, root } = storeFixture();
  for (const { path } of Object.values(layout.config.apps)) {
    mkdirSync(resolve(root, path), { recursive: true });
  }
  const as = (env: NodeJS.ProcessEnv) =>
    textAt(root, base, { HOME: "/home/fixture", PATH: process.env.PATH, ...env });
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
    const send = ["msg", "send", "--to", TECH_CREW, "--key", "k", "--body", "Go."];
    const sent = await coordinator(...send);
    const id = UUID.exec(sent)![0];
    const delivery = `Delivery: ${TECH_CREW} sees it at its next inbox check\n`;
    expect(sent).toBe(`Sent message ${id} to ${TECH_CREW}\n${delivery}`);
    expect(await coordinator(...send)).toBe(
      `Already sent message ${id} to ${TECH_CREW}\n${delivery}`,
    );
    expect(await coordinator("msg", "send", "--to", TECH_CREW, "--fyi", "--body", "News.")).toMatch(
      new RegExp(
        `\\nDelivery: for information only; ${TECH_CREW} sees it at its next inbox check\\n$`,
      ),
    );
    await tech("msg", "inbox");
    expect(await coordinator("msg", "show", id)).toContain("\nState: taken by archie-tech\n");
    await tech("msg", "close", id);
    const history = await tech("msg", "history", TECH_CREW);
    expect(history).toMatch(/^5 events\n/u);
    expect(history).toContain(` game-coordinator sent ${id} to ${TECH_CREW}\n`);
    expect(history).toContain(` archie-tech took ${id}, `);
    expect(history).toContain(` archie-tech closed ${id}\n`);
  });

  it("prints questions on lines that recorded text cannot break", async () => {
    const { art, coordinator, operator } = setup();
    expect(
      await art("question", "open", "q-1", "--title", "Pick\none?\u001b[2K", "--option", "A"),
    ).toBe(
      "Opened question q-1\nNext: question answer q-1 --text TEXT, with the user's exact reply\n",
    );
    await coordinator("msg", "send", "--to", ART_CREW, "--body", "Hi.");
    expect(await operator("question", "list")).toBe(
      `1 question\n- q-1 of ${ART_CREW}, pending: Pick one?\\x1b[2K\n    Option 1: A\n`,
    );
    const status = await operator("status");
    expect(status).toContain("Pick one?\\x1b[2K\n");
    expect(status).not.toContain(ART);
    const answered = await operator("question", "answer", "q-1", "--text", "A");
    expect(answered).toMatch(
      /^Recorded the answer to question q-1\nDecision line for a work file:\n {4}- D<n> .*: A\n/u,
    );
    expect(answered).toContain(`\n1 message for ${ART_CREW} in its inbox: msg inbox\n`);
    expect(await operator("question", "answer", "q-1", "--text", "A")).toMatch(
      /^Already recorded the answer to question q-1\n/u,
    );
    await art("question", "open", "q-2", "--title", "Again?");
    expect(await operator("question", "cancel", "q-2", "--reason", "Moot")).toMatch(
      /^Cancelled question q-2\n/u,
    );
    expect(await operator("question", "list", "--state", "cancelled")).toContain(
      "\n    Reason: Moot\n",
    );
  });

  it("prints memberships, crews, renames, wakes and the store without registry internals", async () => {
    const { coordinator, operator, root, stranger, tech } = setup();
    const rules = `\nFor agents:\n${JOIN_INSTRUCTIONS}`;
    expect(await tech("crew", "join")).toBe(
      `Already a member of ${TECH_CREW} as archie-tech, its lead\n${rules}`,
    );
    await coordinator("msg", "send", "--to", TECH_CREW, "--body", "Go.");
    expect(await tech("crew", "join")).toContain("\nWaiting: 1 message\nNext: msg inbox\n");
    expect(await stranger("crew", "join", TECH_CREW)).toBe(
      `Joined ${TECH_CREW} as archie-tech-pi\nWaiting: 1 message\nNext: msg inbox\n${rules}`,
    );
    // Sessions of one crew write to each other, and the reply names the session.
    await stranger("msg", "send", "--session", "archie-tech", "--body", "Ready?");
    expect(await tech("msg", "inbox", "--peek")).toContain(
      `\nFrom: archie-tech-pi of ${TECH_CREW} (verified)\n` +
        "Reply: msg send --session archie-tech-pi --body TEXT\n",
    );
    const crews = await operator("crew", "list");
    expect(crews).toContain(
      `- ${TECH_CREW}, default: archie-tech (claude, lead), archie-tech-pi (pi)\n`,
    );
    expect(crews).not.toMatch(UUID);
    // The Codex crew's control socket is down, so only the Claude crews pass.
    const checked = await operator("crew", "check", TECH_CREW);
    // A warning prints in the shape of a problem of `check`, with its code, before the count.
    expect(checked).toMatch(
      /\nwarning: archie-tech: [^\n]+ \(conversation-[a-z]+\)\n(?:warning: [^\n]+\n)*\d warnings? in 2 sessions\n$/u,
    );
    expect(checked).toContain(`- archie-tech of ${TECH_CREW}, claude, stopped\n`);
    expect(await operator("wake", "pause")).toBe(
      "Wakes are paused; messages are still stored\nNext: wake resume\n",
    );
    expect(await operator("status")).toMatch(/paused/u);
    expect(await operator("wake", "resume")).toBe(
      `Wakes are on\n${TECH_CREW} sees its messages at its next inbox check\n`,
    );
    const config = join(root, "coordination-kit.json");
    expect(await operator("crew", "rename", TECH_CREW, `${GAME}/eng`)).toBe(
      `Renamed crew ${TECH_CREW} to ${GAME}/eng\nSession archie-tech is now archie-eng\n` +
        `Session archie-tech-pi is now archie-eng-pi\nNext: commit ${config}\n`,
    );
    expect(await tech("crew", "leave")).toBe(
      `archie-eng left ${GAME}/eng\nThe crew's lead is archie-eng-pi\n`,
    );
    expect(await operator("app", "retire", "art-kit")).toBe(
      `Retired app art-kit\nNext: commit ${config}\n`,
    );
    expect(await operator("store", "verify")).toMatch(
      /^Verified \d+ events; the head is sequence \d+\n$/u,
    );
    await expect(operator("store", "prune", "--before", "yesterday")).rejects.toThrow(
      "--before needs an ISO date or timestamp with a timezone",
    );
    expect(await operator("store", "prune", "--before", "2026-01-01")).toMatch(
      /^Pruned the journal from (\d+) to \1 events\n$/u,
    );
    expect(await operator("store", "prune")).toMatch(
      /^Pruned the journal from \d+ to \d+ events\n$/u,
    );
  });

  it("prints one line per file of init and per problem of check", async () => {
    const fixture = liveFixture({ kit: { "sk-0001": workFile("sk-0001", "Item", "started") } });
    const env = { HOME: "/home/fixture", PATH: process.env.PATH };
    const text = textAt(fixture.root, fixture.kit, env);
    const created = await text("init");
    expect(created).toContain(`Kept ${join(fixture.root, "coordination-kit.json")}\n`);
    expect(created).toContain(`Created ${join(fixture.kit, "AGENTS.md")}\n`);
    expect(created).toContain(`Updated ${join(fixture.kit, ".git/info/exclude")}\n`);
    expect(created).not.toContain("crew join");
    expect(await text("init")).toContain(`Kept ${join(fixture.kit, "AGENTS.md")}\n`);
    const checked = await runCli(fixture.kit, env, ["--root", fixture.root, "check", KIT]);
    expect(checked).toMatchObject({ code: 1, err: "" });
    // Each problem names its file as APP:PATH; the count closes the report.
    expect(checked.out).toMatch(
      /(?:^|\n)error: sample-kit:docs\/work\/sk-0001\.md: status must be .* \(status-invalid\)\n/u,
    );
    expect(checked.out).toMatch(
      /\nwarning: sample-kit: the checkout has no Git remote.*\n1 problem, 1 warning in 1 work file of sample-kit\n$/u,
    );
  });

  it("names each app and the store an incomplete work list could not read", () => {
    const app = (name: string, reason: string | null) => ({
      app: name,
      reason,
      status: reason === null ? "available" : "unavailable",
    });
    expect(
      listText({
        apps: [app("sample-game", null), app("sample-kit", "app-path-missing")],
        complete: false,
        items: [],
        [otherApps]: false,
        store: { reason: "journal-corrupt", status: "unavailable" },
      }),
    ).toBe(
      "No work items\n" +
        "Incomplete: could not read sample-kit (app-path-missing), the store (journal-corrupt)\n",
    );
  });

  it("prints each change of a work item and the next command", async () => {
    const parent = "sample-game/tech";
    const fixture = liveFixture({
      game: { "sg-0001": workFile("sg-0001", "Parent", "approved", { owner: parent }) },
      kit: { "sk-0001": workFile("sk-0001", "An item", "approved") },
    });
    const work = (...argv: string[]) =>
      textAt(fixture.root, fixture.kit, {
        CLAUDE_CODE_SESSION_ID: IDS.kit,
        HOME: "/home/fixture",
        PATH: process.env.PATH,
      })("work", ...argv);
    const item = `${KIT}:sk-0001`;
    const hint = "Only this app's items; --all lists every app's\n";
    expect(await work("list")).toBe(`1 work item\n- ${item} approved: An item\n${hint}`);
    const all = await work("list", "--all");
    expect(all).toMatch(/^2 work items\n- sample-game:sg-0001 approved: Parent\n/u);
    expect(all).not.toContain("Only this app's");
    // A search says what it searched for, so no match does not read as no open work.
    expect(await work("list", "Absent")).toBe(`No work items matching "Absent"\n${hint}`);
    expect(await work("list", "An item")).toBe(
      `1 work item matching "An item"\n- ${item} approved: An item\n${hint}`,
    );
    expect(await work("take", "sk-0001", "--parent", "sample-game:sg-0001")).toMatch(
      new RegExp(`^${KIT} has ${item}\\nNext: git -C \\S+ worktree add `),
    );
    expect(await work("take", "sk-0001")).toMatch(new RegExp(`^${KIT} already has ${item}\\n`));
    expect(await work("block", "sk-0001", "--reason", "Waits", "--owner", parent)).toBe(
      `${item} is blocked: Waits\nSent ${parent} a message about it\nNext: work unblock ${item}\n`,
    );
    expect(await work("show", "sk-0001")).toBe(
      `${item}: An item\nWork file: docs/work/sk-0001.md, approved\nCrew: ${KIT}\n` +
        `State: blocked\nBlocked: Waits\nFor ${parent} to clear\nParent: sample-game:sg-0001\n` +
        `Session: ${KIT}, which is stopped\n`,
    );
    const review = `Next: work ready ${item} --summary TEXT --evidence REF\n`;
    expect(await work("unblock", "sk-0001")).toBe(`Unblocked ${item}\n${review}`);
    expect(await work("unblock", "sk-0001")).toBe(`${item} is not blocked\n${review}`);
    expect(await work("review", "sk-0001")).toMatch(
      /^AI review is off for this item\nNext: work ready /u,
    );
    const ready = (summary: string) =>
      work("ready", "sk-0001", "--summary", summary, "--evidence", "ci:1");
    const recorded = `${item} is ready, with this summary and evidence\n`;
    expect(await ready("First")).toContain(recorded);
    expect(await ready("First")).toBe(
      `${item} is already ready, with the same summary and evidence\n` +
        "Next: push status: done in docs/work/sk-0001.md on the default branch, " +
        `then work close ${item}\n`,
    );
    expect(await ready("Second")).toContain(recorded);
    const history = await work("history", "sk-0001");
    expect(history).toContain(` ready by ${KIT}: First; ci:1\n`);
    expect(history).toContain(` ready by ${KIT}: Second; ci:1\n`);
    expect(await work("drop", "sk-0001")).toBe(`Dropped ${item}\n`);
    expect(await work("drop", "sk-0001")).toBe(`No session has ${item}\n`);
    expect(
      await work("new", "sk-0002", "--title", "New", "--scope", "Do it.", "--ai-review", "off"),
    ).toBe(
      `Wrote ${KIT}:sk-0002, proposed, to ${join(fixture.kit, "docs/work/sk-0002.md")}\n` +
        `Next: commit the file on the default branch, then work take ${KIT}:sk-0002\n`,
    );
    const sha = commit(fixture.kit, "Finish sk-0001", {
      "docs/work/sk-0001.md": workFile("sk-0001", "An item", "done"),
    });
    const closed = `as done, released by commit ${sha.slice(0, 12)}\n`;
    expect(await work("close", "sk-0001")).toBe(`Closed ${item} ${closed}`);
    expect(await work("close", "sk-0001")).toBe(`${item} is already closed\n`);
    expect(await work("show", "sk-0001")).toContain(`\nState: closed ${closed}`);
  });

  it.each([
    ["a".repeat(40), `its released commit ${"a".repeat(12)}`],
    [
      "b".repeat(40),
      `the later commit ${"b".repeat(12)}, as its released commit ${"a".repeat(12)} has no complete CI result,`,
    ],
  ])("names the commit whose CI keeps an item open: %s", (sha, where) => {
    const result = {
      app: "sample",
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
      schema: 1 as const,
      sync: { code: "work-remote-unreachable", status: "pending" as const },
      workFile: { path: "docs/work/s-0001.md", status: "done" },
    };
    // What init skipped is a warning on stderr; stdout lists what it did.
    expect(
      initWorkspaceText({
        changes: [],
        configFile: "/w/coordination-kit.json",
        duplicate: true,
        files: [],
        instructions: [],
        kit: null,
        next: [],
        unavailable: [{ app: "gone", reason: "app-path-missing" }],
      }),
    ).toEqual({
      err: "warning: gone: skipped: its checkout cannot be read (app-path-missing)\n",
      out: "Kept /w/coordination-kit.json\n",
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
