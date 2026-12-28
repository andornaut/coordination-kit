import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { cliAt, runCli, textAt } from "../../testCli.ts";

const TECH_ADDRESS = "archies-dog-walks/tech";

function cli(root: string, cwd: string, env: NodeJS.ProcessEnv) {
  return cliAt(root, cwd, { HOME: "/home/fixture", ...env });
}

function sessionName(layout: Layout, conversation: string): string {
  return readRegistry(layout).sessions.find((session) => session.conversation === conversation)!
    .name;
}

describe("msg send --workspace", () => {
  it("delivers between two roots, and the printed reply reaches the sender", async () => {
    // Both roots have the same projects and conversations: neither takes the other's for its own.
    const here = storeFixture();
    const there = storeFixture();
    const [hereRoot, thereRoot] = [realpathSync(here.root), realpathSync(there.root)];
    const fromSession = sessionName(here.layout, TECH);
    await runningServer(there.layout, sessionName(there.layout, COORDINATOR));
    const tech = cli(here.root, here.base, { CLAUDE_CODE_SESSION_ID: TECH });
    const send = ["msg", "send", "--workspace", there.root, "--key", "k", "--body", "Ready."];
    const sent = await tech(...send);
    expect(sent.code, sent.err).toBe(EXIT_OK);
    expect(sent.json).toMatchObject({
      duplicate: false,
      message: { from: TECH_ADDRESS, fromRoot: hereRoot, fromSession, to: "game-coordinator" },
      wake: { status: "accepted" },
    });
    const wake = readWakeFile(wakeFilePath(there.layout, sessionName(there.layout, COORDINATOR)));
    expect(wake).toMatchObject({ count: 1 });
    // The key is the sender's own in its root.
    expect((await tech(...send)).json).toMatchObject({ duplicate: true });
    const id = (sent.json!.message as { id: string }).id;
    withStore(there.layout, (store) => {
      expect(store.event(`msg.sent:${id}`)).toMatchObject({
        actor: { conversation: null, address: ELSEWHERE },
        payload: { from: ELSEWHERE, fromAddress: TECH_ADDRESS, fromRoot: hereRoot, fromSession },
      });
    });

    const coordinator = cli(there.root, there.base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const text = textAt(there.root, there.base, { CLAUDE_CODE_SESSION_ID: COORDINATOR });
    const listed = await text("msg", "list");
    expect(listed).toContain(
      [
        `From: ${TECH_ADDRESS} (claude) in ${hereRoot}`,
        `Reply: msg send --workspace ${hereRoot} --to ${TECH_ADDRESS} --harness claude --body TEXT`,
      ].join("\n"),
    );
    const reply = listed.match(/^Reply: (.*) --body TEXT$/mu)![1]!.split(" ");
    expect((await coordinator(...reply, "--body", "Thanks.")).code).toBe(EXIT_OK);
    expect((await tech("msg", "list")).json).toMatchObject({
      messages: [{ body: "Thanks.", from: "game-coordinator", fromRoot: thereRoot }],
    });
    const shown = await text("msg", "show", id);
    expect(shown.replace(/^Sent: .*$/mu, "Sent: TIME")).toBe(
      [
        "Message",
        `ID: ${id}`,
        `From: ${TECH_ADDRESS} (claude) in ${hereRoot}`,
        `Reply: msg send --workspace ${hereRoot} --to ${TECH_ADDRESS} --harness claude --body TEXT`,
        "Sent: TIME",
        "State: taken by game-coordinator (claude)",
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
    const shell = (...argv: string[]) =>
      runCli(outside, { HOME: "/home/fixture" }, ["--format=json", ...argv]);
    expect(
      (await shell("msg", "send", "--workspace", there.root, "--to", TECH_ADDRESS, "--body", "x"))
        .json,
    ).toMatchObject({ message: { from: OPERATOR, fromRoot: null, to: TECH_ADDRESS } });
    const session = sessionName(there.layout, TECH);
    const toHarness = ["--to", TECH_ADDRESS, "--harness", "claude", "--body", "x"];
    expect(
      (await shell("msg", "send", "--workspace", there.root, ...toHarness)).json,
    ).toMatchObject({
      message: { session, to: TECH_ADDRESS },
    });
    writeFileSync(join(outside, "file"), "");
    for (const path of [outside, join(outside, "file"), join(outside, "DO_NOT_PRINT")]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await shell("msg", "send", "--workspace", path, "--body", "x");
      const reason =
        "the workspace folder is missing or has no coordination-kit.json: give the folder that holds it";
      expect(result).toMatchObject({
        code: EXIT_REFUSED,
        err: `${JSON.stringify({ error: "workspace-missing", reason })}\n`,
      });
      expect(result.err).not.toContain(path);
      expect(result.err).not.toContain("DO_NOT_PRINT");
    }
    const unknown = ["msg", "send", "--workspace", there.root, "--to", "nobody/none"];
    expect(await shell(...unknown, "--body", "x")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"recipient-unknown","reason":"there is no project nobody; session list prints the addresses"}\n',
    });
    const work = ["msg", "send", "--workspace", there.root, "--link", "work:ck-0001"];
    expect((await shell(...work, "--body", "x")).code).toBe(EXIT_USAGE);

    // A root without a project at `.` names its roles; a root this version cannot read is refused.
    const bare = join(outside, "DO_NOT_PRINT");
    mkdirSync(bare);
    execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: bare });
    writeFileSync(join(bare, ".gitignore"), "/.coordination-kit/\n");
    writeFixtureJson(join(bare, "coordination-kit.json"), {
      projects: { a: { path: "../a" }, b: { roles: ["x", "y"], defaultRole: "x", path: "../b" } },
      schema: 4,
    });
    expect(await shell("msg", "send", "--workspace", "DO_NOT_PRINT", "--body", "x")).toMatchObject({
      code: EXIT_REFUSED,
      err: '{"error":"recipient-required","reason":"no project at the root: give --to","roles":["a","b/x","b/y"]}\n',
    });
    writeFixtureJson(join(bare, "coordination-kit.json"), {
      projects: { a: { path: "." } },
      schema: 3,
    });
    const unreadable = await shell("msg", "send", "--workspace", "DO_NOT_PRINT", "--body", "x");
    const reason =
      "the workspace configuration is invalid (/schema: must be 4); restore coordination-kit.json";
    expect(unreadable).toMatchObject({
      code: EXIT_REFUSED,
      err: `${JSON.stringify({ error: "workspace-unreadable", reason })}\n`,
    });
    expect(unreadable.err).not.toContain(bare);
    expect(unreadable.err).not.toContain("DO_NOT_PRINT");
  });

  it("sends from a session without a known role as such, never as the operator", async () => {
    const here = storeFixture();
    const there = storeFixture();
    const hereRoot = realpathSync(here.root);
    const send = ["msg", "send", "--workspace", there.root, "--body"];
    const unbound = cli(here.root, here.base, {
      CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000e1",
    });
    const ambiguous = cli(here.root, here.base, {
      CLAUDE_CODE_SESSION_ID: TECH,
      CODEX_THREAD_ID: TECH,
    });
    const outside = scratchDirectory("coordination-kit-outside-");
    const rootless = (...argv: string[]) =>
      runCli(outside, { CLAUDE_CODE_SESSION_ID: TECH, HOME: "/home/fixture" }, [
        "--format=json",
        ...argv,
      ]);
    for (const [run, body, fromRoot] of [
      [unbound, "Unregistered.", hereRoot],
      [ambiguous, "Ambiguous.", hereRoot],
      [rootless, "Rootless.", null],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      expect((await run(...send, body)).json).toMatchObject({
        message: { from: ELSEWHERE, fromRoot },
      });
    }
    const out = await textAt(there.root, there.base, { CLAUDE_CODE_SESSION_ID: COORDINATOR })(
      "msg",
      "list",
    );
    expect(out).toContain(`From: session without a known role in ${hereRoot}\nSent: `);
    expect(out).toMatch(/^From: session without a known role\nSent: /mu);
  });

  it("sends within a root from a session without a role, which hears that no one can reply", async () => {
    const { base, root } = storeFixture();
    const from = realpathSync(root);
    const env = { CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000e3" };
    const ambiguous = { CLAUDE_CODE_SESSION_ID: TECH, CODEX_THREAD_ID: TECH };
    const send = ["msg", "send", "--to", TECH_ADDRESS, "--body", "x"];
    expect((await cli(root, base, env)(...send)).json).toMatchObject({
      message: { from: ELSEWHERE, fromRoot: from, senderVerification: "declared" },
    });
    expect((await cli(root, base, ambiguous)(...send)).json).toMatchObject({
      message: { from: ELSEWHERE, fromRoot: from },
    });
    expect(await textAt(root, base, env)(...send)).toContain(
      "\nNo one can reply, because this session has no known role; session join ADDRESS gives it one\n",
    );
    // It can only send.
    expect((await cli(root, base, env)("msg", "list")).code).toBe(EXIT_REFUSED);
    const unknown = await cli(root, base, env)("msg", "send", "--to", "nobody", "--body", "x");
    expect(unknown.err).toContain("recipient-unknown");
  });

  it("reads a linked worktree as its main checkout, the target's and the caller's", async () => {
    const here = storeFixture();
    const there = storeFixture();
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd,
      });
    const worktrees = [here, there].map(({ base, root }) => {
      git(root, "add", "-A");
      git(root, "commit", "-qm", "init");
      git(root, "worktree", "add", "-q", join(base, "linked"));
      return join(base, "linked");
    });
    const tech = cli(worktrees[0]!, here.base, { CLAUDE_CODE_SESSION_ID: TECH });
    const sent = await tech("msg", "send", "--workspace", worktrees[1]!, "--body", "x");
    expect(sent.json).toMatchObject({
      message: { from: TECH_ADDRESS, fromRoot: realpathSync(here.root) },
    });
    expect(existsSync(join(worktrees[1]!, ".coordination-kit"))).toBe(false);
    withStore(there.layout, (store) => {
      expect(store.events({ kinds: ["msg.sent"] })).toHaveLength(1);
    });
    // A worktree of the caller's own root is that root.
    expect((await tech("msg", "send", "--workspace", here.root, "--body", "x")).json).toMatchObject(
      {
        message: { fromRoot: null, senderVerification: "verified" },
      },
    );
  });

  it("sends a message to the caller's own root as any other", async () => {
    const { base, root } = storeFixture();
    const tech = cli(root, base, { CLAUDE_CODE_SESSION_ID: TECH });
    expect((await tech("msg", "send", "--workspace", root, "--body", "x")).json).toMatchObject({
      message: { from: TECH_ADDRESS, fromRoot: null, senderVerification: "verified" },
    });
    // A session without a role there is never refused for its sender.
    const unbound = cli(root, base, {
      CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-0000000000e2",
    });
    expect((await unbound("msg", "send", "--workspace", root, "--body", "x")).json).toMatchObject({
      message: { from: ELSEWHERE, fromRoot: realpathSync(root) },
    });
  });

  it("takes a folder with state as its own root when Git fails there", async () => {
    const there = storeFixture();
    const operator = (...argv: string[]) =>
      runCli(there.base, { HOME: "/home/fixture" }, ["--format=json", ...argv]);
    const send = ["msg", "send", "--workspace", there.root, "--body", "x"];
    expect((await operator(...send)).code).toBe(EXIT_OK);
    // A `.git` file that Git cannot follow, in a root whose store exists.
    rmSync(join(there.root, ".git"), { recursive: true });
    writeFileSync(join(there.root, ".git"), "gitdir: /nonexistent\n");
    const sent = await operator(...send);
    expect(sent.code, sent.err).toBe(EXIT_OK);
    expect(sent.json).toMatchObject({ message: { from: OPERATOR } });
    withStore(there.layout, (store) => {
      expect(store.events({ kinds: ["msg.sent"] })).toHaveLength(2);
    });
  });
});
