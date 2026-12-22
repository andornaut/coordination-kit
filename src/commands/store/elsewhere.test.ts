import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runningServer } from "../../adapters/claude/testFixture.ts";
import { readWakeFile, wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { ELSEWHERE, OPERATOR } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED, EXIT_USAGE } from "../../core/cli/io.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { scratchDirectory, writeFixtureJson } from "../../core/testFixtures.ts";
import { readRegistry } from "../../registry/store.ts";
import { COORDINATOR, storeFixture, TECH, withStore } from "../../store/testStore.ts";
import { cliAt, runCli } from "../../testCli.ts";

const TECH_CREW = "archies-dog-walks/tech";

function cli(root: string, cwd: string, env: NodeJS.ProcessEnv) {
  return cliAt(root, cwd, { HOME: "/home/fixture", ...env });
}

function sessionName(layout: Layout, conversation: string): string {
  return readRegistry(layout).sessions.find((session) => session.conversation === conversation)!
    .name;
}

describe("msg send --workspace", () => {
  it("delivers between two roots, and the printed reply reaches the sender", async () => {
    // Both roots have the same apps and conversations: neither takes the other's for its own.
    const here = storeFixture();
    const there = storeFixture();
    await runningServer(there.layout, sessionName(there.layout, COORDINATOR));
    const tech = cli(here.root, here.base, { CLAUDE_CODE_SESSION_ID: TECH });
    const send = ["msg", "send", "--workspace", there.root, "--key", "k", "--body", "Ready."];
    const sent = await tech(...send);
    expect(sent.code, sent.err).toBe(EXIT_OK);
    expect(sent.json).toMatchObject({
      duplicate: false,
      message: { from: TECH_CREW, fromRoot: here.root, to: "game-coordinator" },
      wake: { status: "accepted" },
    });
    const wake = readWakeFile(wakeFilePath(there.layout, sessionName(there.layout, COORDINATOR)));
    expect(wake).toMatchObject({ count: 1 });
    // The key is the sender's own in its root.
    expect((await tech(...send)).json).toMatchObject({ duplicate: true });
    const id = (sent.json!.message as { id: string }).id;
    withStore(there.layout, (store) => {
      expect(store.event(`msg.sent:${id}`)).toMatchObject({
        actor: { conversation: null, crew: ELSEWHERE },
        payload: { from: ELSEWHERE, fromCrew: TECH_CREW, fromRoot: here.root },
      });
    });

    const coordinator = cli(there.root, there.base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const inbox = await coordinator("msg", "inbox");
    expect(inbox.out).toContain(
      [
        `From: ${TECH_CREW} in ${here.root}`,
        `Reply: msg send --workspace ${here.root} --to ${TECH_CREW} --body TEXT`,
      ].join("\n"),
    );
    const reply = inbox.out.match(/^Reply: (.*) --body TEXT$/mu)![1]!.split(" ");
    expect((await coordinator(...reply, "--body", "Thanks.")).code).toBe(EXIT_OK);
    expect((await tech("msg", "inbox", "--format=json")).json).toMatchObject({
      messages: [{ body: "Thanks.", from: "game-coordinator", fromRoot: there.root }],
    });
    const shown = (await coordinator("msg", "show", id, "--format=text")).out;
    expect(shown.replace(/^Sent: .*$/mu, "Sent: TIME")).toBe(
      [
        "Message",
        `ID: ${id}`,
        `From: ${TECH_CREW} in ${here.root}`,
        `Reply: msg send --workspace ${here.root} --to ${TECH_CREW} --body TEXT`,
        "Sent: TIME",
        "State: taken",
        "Wake: accepted",
        "Body:",
        "    Ready.",
        "",
      ].join("\n"),
    );
  });

  it("sends as the operator from a folder without a root, and refuses what it cannot deliver", async () => {
    const there = storeFixture();
    const outside = scratchDirectory("coordination-kit-outside-");
    const shell = (...argv: string[]) => runCli(outside, { HOME: "/home/fixture" }, argv);
    expect(
      (await shell("msg", "send", "--workspace", there.root, "--to", TECH_CREW, "--body", "x"))
        .json,
    ).toMatchObject({ message: { from: OPERATOR, fromRoot: null, to: TECH_CREW } });
    const toSession = ["msg", "send", "--workspace", there.root, "--session"];
    expect(
      (await shell(...toSession, sessionName(there.layout, TECH), "--body", "x")).json,
    ).toMatchObject({ message: { from: OPERATOR, session: sessionName(there.layout, TECH) } });
    expect(await shell("msg", "send", "--workspace", outside, "--body", "x")).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"workspace-missing","reason":"${outside}"}\n`,
    });
    const unknown = ["msg", "send", "--workspace", there.root, "--to", "nobody/none"];
    expect(await shell(...unknown, "--body", "x")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"recipient-unregistered"}\n',
    });
    const work = ["msg", "send", "--workspace", there.root, "--link", "work:ck-0001"];
    expect((await shell(...work, "--body", "x")).code).toBe(EXIT_USAGE);

    // A root without an app at `.` names its crews; a root this version cannot read is refused.
    const bare = join(outside, "bare");
    mkdirSync(bare);
    execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: bare });
    writeFileSync(join(bare, ".gitignore"), "/.coordination-kit/\n");
    writeFixtureJson(join(bare, "coordination-kit.json"), {
      apps: { a: { path: "../a" }, b: { crews: ["x", "y"], defaultCrew: "x", path: "../b" } },
      schema: 3,
    });
    expect(await shell("msg", "send", "--workspace", "bare", "--body", "x")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"recipient-required","reason":"no app at the root: give --to","crews":["a","b/x","b/y"]}\n',
    });
    writeFixtureJson(join(bare, "coordination-kit.json"), {
      apps: { a: { path: "." } },
      schema: 4,
    });
    expect(await shell("msg", "send", "--workspace", "bare", "--body", "x")).toMatchObject({
      code: EXIT_REFUSED,
      err: `{"error":"workspace-unreadable","reason":"${bare}: /schema: must be 3"}\n`,
    });
  });

  it("sends a message to the caller's own root as any other", async () => {
    const { base, root } = storeFixture();
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    expect((await tech("msg", "send", "--workspace", root, "--body", "x")).json).toMatchObject({
      message: { from: TECH_CREW, fromRoot: null, senderVerification: "verified" },
    });
  });
});
