// Addresses of another workspace: where a command finds them, and who a message is from there.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { runningClient } from "../../adapters/claude/testFixture.ts";
import { readWakeFile, wakeFilePath } from "../../adapters/shared/wakeFile.ts";
import { ELSEWHERE, OPERATOR } from "../../core/address.ts";
import { EXIT_OK, EXIT_REFUSED } from "../../core/cli/io.ts";
import { rememberWorkspace } from "../../core/configuration/findWorkspace.ts";
import { loadLayout } from "../../core/configuration/layout.ts";
import { scratchDirectory, writeFixtureJson } from "../../core/testFixtures.ts";
import { registerSessions } from "../../registry/testRegistry.ts";
import { storeFixture, TECH, withStore } from "../../store/testStore.ts";
import { cliAt, runCli, textAt } from "../../testCli.ts";

const TECH_ADDRESS = "archies-dog-walks/tech";
const DESK = "00000000-0000-4000-8000-0000000000f1";
const STRANGER = "00000000-0000-4000-8000-0000000000f2";
const HOME = "/nonexistent/fixture";

const claude = (conversation: string) => ({ CLAUDE_CODE_SESSION_ID: conversation, HOME });

/** A workspace NAME below PARENT whose one project, of the same ID, has the roles desk and yard. */
function workspace(parent: string, name: string) {
  const root = join(parent, name);
  mkdirSync(root);
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
  writeFileSync(join(root, ".gitignore"), "/.coordination-kit/\n");
  writeFixtureJson(join(root, "coordination-kit.json"), {
    projects: { depot: { defaultRole: "desk", path: ".", roles: ["desk", "yard"] } },
    schema: 4,
  });
  const layout = loadLayout(root);
  registerSessions(layout, [{ address: "depot/desk", conversation: DESK }]);
  rememberWorkspace(root);
  return { layout, root };
}

/** Forget every workspace but `roots`. */
function known(...roots: string[]) {
  vi.stubEnv("XDG_STATE_HOME", scratchDirectory("user-state-"));
  for (const root of roots) {
    rememberWorkspace(root);
  }
}

/** Two workspaces that the user has used, and a folder that is in neither. */
function workspaces() {
  const here = storeFixture();
  known(realpathSync(here.root));
  const parent = realpathSync(scratchDirectory("coordination-kit-parent-"));
  const there = workspace(parent, "there");
  const outside = realpathSync(scratchDirectory("coordination-kit-outside-"));
  return { here, hereRoot: realpathSync(here.root), outside, parent, there };
}

const sent = (...rest: string[]) => ["msg", "send", ...rest, "--body", "Ready."];

describe("msg send to another workspace", () => {
  it("delivers between two workspaces, and the printed reply reaches the sender", async () => {
    const { here, hereRoot, there } = workspaces();
    await runningClient(there.layout, "depot-desk");
    const tech = cliAt(here.root, here.base, claude(TECH));
    const first = await tech(...sent("--to", "depot", "--key", "k"));
    expect(first.code, first.err).toBe(EXIT_OK);
    expect(first.json).toMatchObject({
      duplicate: false,
      message: { from: TECH_ADDRESS, fromRoot: hereRoot, to: "depot/desk" },
      wake: { status: "accepted" },
    });
    expect(readWakeFile(wakeFilePath(there.layout, "depot-desk"))).toMatchObject({ count: 1 });
    // The key is the sender's own in its root.
    expect((await tech(...sent("--to", "depot", "--key", "k"))).json).toMatchObject({
      duplicate: true,
    });
    const { id } = first.json!.message as { id: string };
    withStore(there.layout, (store) => {
      expect(store.event(`msg.sent:${id}`)).toMatchObject({
        actor: { address: ELSEWHERE, conversation: null },
        payload: { from: ELSEWHERE, fromAddress: TECH_ADDRESS, fromRoot: hereRoot },
      });
    });
    const listed = await textAt(there.root, there.root, claude(DESK))("msg", "list");
    expect(listed).toContain(
      [
        `From: ${TECH_ADDRESS} (claude) in ${hereRoot}`,
        `Reply: msg send --to ${TECH_ADDRESS} --harness claude --body TEXT`,
      ].join("\n"),
    );
    const reply = listed.match(/^Reply: (.*) --body TEXT$/mu)![1]!.split(" ");
    const desk = cliAt(there.root, there.root, claude(DESK));
    expect((await desk(...reply, "--body", "Thanks.")).code).toBe(EXIT_OK);
    expect((await tech("msg", "list")).json).toMatchObject({
      messages: [{ body: "Thanks.", from: "depot/desk", fromRoot: there.root }],
    });
  });

  it("names the root in the reply when the sender's address does not find it", async () => {
    const { here, hereRoot, there } = workspaces();
    await cliAt(here.root, here.base, claude(TECH))(...sent("--to", "depot"));
    known(there.root);
    expect(await textAt(there.root, there.root, claude(DESK))("msg", "list")).toContain(
      `\nReply, with --root ${hereRoot}: msg send --to ${TECH_ADDRESS} --harness claude --body TEXT\n`,
    );
  });

  it("sends with --root as the role that the session has in its own workspace", async () => {
    const { hereRoot, outside, there } = workspaces();
    for (const cwd of [hereRoot, outside]) {
      // eslint-disable-next-line no-await-in-loop
      const { json } = await cliAt(there.root, cwd, claude(TECH))(...sent("--to", "depot/yard"));
      expect(json).toMatchObject({
        message: { from: TECH_ADDRESS, fromRoot: hereRoot, to: "depot/yard" },
      });
    }
  });

  it("sends as in its own workspace from a session whose command names another root", async () => {
    const { here, there } = workspaces();
    const desk = cliAt(here.root, here.base, claude(DESK));
    expect((await desk(...sent("--to", "depot/yard"))).json).toMatchObject({
      message: { from: "depot/desk", fromRoot: null, senderVerification: "verified" },
    });
    withStore(there.layout, (store) =>
      expect(store.events({ kinds: ["msg.sent"] })).toHaveLength(1),
    );
  });

  it("sends as the operator from any folder, and refuses what it cannot deliver", async () => {
    const { outside, parent, there } = workspaces();
    const shell = (...argv: string[]) => runCli(outside, { HOME }, ["--format=json", ...argv]);
    expect((await shell(...sent("--to", "depot", "--harness", "claude"))).json).toMatchObject({
      message: { from: OPERATOR, fromRoot: null, session: "depot-desk", to: "depot/desk" },
    });
    expect((await shell(...sent("--to", "nobody"))).err).toBe(
      `${JSON.stringify({
        error: "recipient-unknown",
        reason: "no workspace that this user has used has a project nobody; name it with --root",
      })}\n`,
    );
    expect((await shell(...sent("--to", "depot/none"))).err).toContain("recipient-unknown");

    const twin = workspace(parent, "twin");
    expect((await shell(...sent("--to", "depot"))).err).toBe(
      `${JSON.stringify({
        error: "project-ambiguous",
        reason: `several workspaces have a project depot: ${there.root}, ${twin.root}; name the workspace with --root`,
      })}\n`,
    );
    const named = await cliAt(twin.root, outside, { HOME })(...sent("--to", "depot"));
    expect(named.code, named.err).toBe(EXIT_OK);
    expect(existsSync(join(twin.root, ".coordination-kit", "coordination"))).toBe(true);
  });

  it("refuses a workspace that this version cannot read", async () => {
    const { outside, there } = workspaces();
    const file = join(there.root, "coordination-kit.json");
    writeFileSync(file, readFileSync(file, "utf8").replace('"schema": 4', '"schema": 3'));
    const { code, err } = await runCli(outside, { HOME }, [
      "--format=json",
      ...sent("--to", "depot"),
    ]);
    expect(code).toBe(EXIT_REFUSED);
    expect(err).toBe(
      `${JSON.stringify({
        error: "workspace-unreadable",
        reason:
          "the workspace configuration is invalid (/schema: must be 4); restore coordination-kit.json",
      })}\n`,
    );
  });

  it("reads a linked worktree of the sender's root as its main checkout", async () => {
    const { here, hereRoot } = workspaces();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: here.root,
      });
    git("add", "-A");
    git("commit", "-qm", "init");
    const linked = join(here.base, "linked");
    git("worktree", "add", "-q", linked);
    const tech = cliAt(linked, here.base, claude(TECH));
    expect((await tech(...sent("--to", "depot"))).json).toMatchObject({
      message: { from: TECH_ADDRESS, fromRoot: hereRoot },
    });
    expect(existsSync(join(linked, ".coordination-kit"))).toBe(false);
  });
});

describe("a session without a role", () => {
  it("sends as such to its own root and another, never as the operator", async () => {
    const { here, hereRoot, outside, there } = workspaces();
    const ambiguous = { ...claude(TECH), CODEX_THREAD_ID: TECH };
    for (const env of [claude(STRANGER), ambiguous]) {
      for (const to of ["depot", TECH_ADDRESS]) {
        // eslint-disable-next-line no-await-in-loop
        expect((await cliAt(here.root, here.base, env)(...sent("--to", to))).json).toMatchObject({
          message: { from: ELSEWHERE, fromRoot: hereRoot, senderVerification: "declared" },
        });
      }
    }
    const rootless = await runCli(outside, claude(STRANGER), [
      "--format=json",
      ...sent("--to", "depot"),
    ]);
    expect(rootless.json).toMatchObject({ message: { from: ELSEWHERE, fromRoot: null } });
    const out = await textAt(there.root, there.root, claude(DESK))("msg", "list");
    expect(out).toContain(`From: session without a known role in ${hereRoot}\nSent: `);
    expect(out).toMatch(/^From: session without a known role\nSent: /mu);
  });

  it("hears that no one can reply, and can only send", async () => {
    const { root } = storeFixture();
    const text = await textAt(root, root, claude(STRANGER))(...sent("--to", TECH_ADDRESS));
    expect(text).toContain(
      "\nNo one can reply, because this session has no known role; session join ADDRESS gives it one\n",
    );
    expect((await cliAt(root, root, claude(STRANGER))("msg", "list")).code).toBe(EXIT_REFUSED);
  });
});

describe("a command without --root", () => {
  it("finds the workspace of the project that it names", async () => {
    const { hereRoot, outside, there } = workspaces();
    for (const cwd of [outside, hereRoot]) {
      for (const argv of [
        ["session", "list", "depot/desk"],
        ["session", "list", "--harness", "claude", "depot"],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const { code, err, out } = await runCli(cwd, { HOME }, argv);
        expect(code, err).toBe(EXIT_OK);
        expect(out).toContain("- depot/desk");
      }
    }
    const show = await runCli(outside, { HOME }, ["work", "history", "depot:dp-0001"]);
    expect(show.err).not.toContain("coordination-kit.json");
    const nowhere = await runCli(outside, { HOME }, ["session", "list", "nobody"]);
    expect(nowhere.err).toContain("has a project nobody; name it with --root (project-unknown)");
    // The own project wins, and a root that is given is the only one.
    writeFixtureJson(join(there.root, "coordination-kit.json"), {
      projects: { "game-coordinator": { path: "." } },
      schema: 4,
    });
    const own = await runCli(hereRoot, { HOME }, ["session", "list", "game-coordinator"]);
    expect(own.out).toContain("- game-coordinator");
    const given = await cliAt(hereRoot, outside, { HOME })("session", "list", "depot");
    expect(given.code).toBe(EXIT_REFUSED);
  });
});
