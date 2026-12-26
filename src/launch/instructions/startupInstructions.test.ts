import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { OPERATOR } from "../../core/address.ts";
import { keyedMessageId } from "../../core/ids.ts";
import type { StoredMessage } from "../coordination.ts";
import { runInstruct } from "../sessions/instruct.ts";
import { command } from "../testing/command.ts";
import { role } from "../testing/coordinationKit.ts";
import { installKit } from "../testing/installedKit.ts";
import { id, workspace } from "../testing/workspace.ts";
import type { Session } from "../types.ts";
import { queueStartupMessage } from "./startupInstructions.ts";

const instruct = command(runInstruct);

const ID = "12345678-1234-1234-1234-123456789abc";

const session = (): Session => ({
  name: "ada",
  title: "ada",
  address: "ada",
  lead: true,
  harness: "codex",
  mode: "auto",
  state: "missing",
  conversation: id(1),
  cwd: "/repo",
  tmuxSession: "codex-fixture",
  marker: "fixture-marker",
});

/**
 * The role ada/tech with a Codex and a Claude session in one working directory, and ops without
 * any.
 */
const roles = (root: string) => [
  role(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  role("ops", { cwd: root }),
];

/** A session list, an instructions file at its root and what sends it. */
function sending(t: TestContext) {
  const { ck, root, sent, state } = workspace(t, roles);
  const instructions = { hash: "instructions-hash", path: join(root, "instructions.md") };
  writeFileSync(instructions.path, "Now:\n");
  const send = (to: Parameters<typeof queueStartupMessage>[2] = session()) =>
    queueStartupMessage({ coordination: ck }, root, to, instructions);
  return { ck, send, sent, state };
}

test("the startup message reports sender verification independently of its wake outcome", async (t) => {
  const { send, state } = sending(t);
  state.send = () => ({ id: "m", senderVerification: "unverified", wake: "refused" });
  assert.deepEqual(await send(), {
    id: "m",
    state: "sent",
    senderVerification: "unverified",
    wake: "refused",
  });
});

test("the key of the startup message stays the same for the same input", async (t) => {
  const { send, sent } = sending(t);
  const { id: message } = await send();
  // Another key would send every running session its instructions again.
  const input = `["startup-instructions","ada","codex","${id(1)}","instructions-hash"]`;
  const key = `startup-message:${createHash("sha256").update(input).digest("hex")}`;
  assert.deepEqual(sent, [{ body: "Now:\n", key, session: "ada" }]);
  assert.equal(message, keyedMessageId(OPERATOR, key));
});

test("a Vibe session that a wake does not reach is to collect its startup message", async (t) => {
  const { send, state } = sending(t);
  const vibe = { name: "ada", harness: "vibe" as const, conversation: ID };
  const next = async (message: Partial<StoredMessage>) => {
    state.send = () => message;
    return (await send(vibe)).nextAction;
  };
  assert.match((await next({ wake: "refused" })) ?? "", /tell the session to run msg list/);
  assert.equal(await next({ wake: "accepted" }), undefined);
  assert.equal(await next({ wake: "refused", state: "closed" }), undefined);
});

test("the startup message reuses its key and reports an ambiguous send with its cause", async (t) => {
  const { ck, send, sent } = sending(t);
  const first = await send();
  assert.equal(first.state, "sent");
  assert.equal((await send()).id, first.id);
  assert.deepEqual(sent[0], sent[1]);
  // Another session of the role has its own message.
  const other = { ...session(), name: "ada-2", conversation: id(2) };
  assert.notEqual((await send(other)).id, first.id);
  ck.sendMessage = async () => {
    throw new Error("store locked");
  };
  assert.deepEqual(await send(), {
    id: first.id,
    state: "unverified",
    reason: "It is unknown whether the message was stored: store locked",
  });
});

test("instructions state the facts, the command of the kit, and the project and role instructions", async (t) => {
  const { launches, root, run, sent, state } = workspace(t, roles);
  const documents = join(root, "docs/roles");
  mkdirSync(documents, { recursive: true });
  const project = "# Ada\n\nShare each fixture report.\n";
  const own = "# Tech\n\nReview each fixture release.\n";
  writeFileSync(join(documents, "ada.md"), project);
  writeFileSync(join(documents, "tech.md"), own);
  state.projectInstructions = { ada: join(documents, "ada.md") };
  state.roles[0]!.instructions = join(documents, "tech.md");
  state.roles[0]!.codexNativeCwd = root;
  const { code, report } = await run(instruct, "ada/tech");
  // It writes the instructions also of a session that is not live, and sends them only to a live
  // one.
  assert.equal(code, 1);
  assert.equal(report.schema, 7);
  assert.deepEqual([launches(), sent], [[], []]);
  const [codex, claude] = report.sessions.map(({ instructions }: Session) =>
    readFileSync(instructions!.path, "utf8"),
  );
  const kit = `node ${installKit(root)} --root ${root}`;
  const shared = [
    "Your work items: none.",
    "",
    `Coordination Kit, for messages, questions, work items and sessions: ${kit} help`,
    "Use this prefix for each of its commands, also from linked worktrees.",
    `For the rules of your work, run ${kit} instructions show work, ` +
      "now and after a context compaction.",
    "When the user asks for the status, or what is live, in progress or next, run " +
      `${kit} status ada, and for how to report it, ${kit} instructions show status.`,
    "",
    `## Project instructions: ${join(documents, "ada.md")}`,
    "",
    `Relative links in this section start from ${documents}.`,
    "",
    project,
    `## Role instructions: ${join(documents, "tech.md")}`,
    "",
    `Relative links in this section start from ${documents}.`,
    "",
    own,
  ];
  assert.equal(
    codex,
    [
      "You are the session ada/tech (codex). It has joined the role: do not run session join.",
      "You lead the role: its messages come to you, unless they name another session or its item.",
      "Other sessions of the role: ada/tech (claude).",
      `Working directory: ${root}/ada`,
      "Permission mode: auto.",
      `The Codex app lists this conversation under ${root}. Work only in the working directory.`,
      ...shared,
    ].join("\n"),
  );
  assert.equal(
    claude,
    [
      "You are the session ada/tech (claude). It has joined the role: do not run session join.",
      "ada/tech (codex) leads the role, and the role's messages go there.",
      "Other sessions of the role: ada/tech (codex, lead).",
      `Working directory: ${root}/ada`,
      "Permission mode: auto.",
      ...shared,
    ].join("\n"),
  );
});
