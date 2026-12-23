import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import {
  operatorMessageId,
  orientationId,
  orientationKey,
  queueOrientation,
} from "./session-instructions.ts";
import { runSessionCommand } from "./sessions.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordination-kit.ts";
import { id, workspace } from "./testing/workspace.ts";
import type { Harness, Ports, Session } from "./types.ts";

const sessions = command(runSessionCommand);

/** The layout of a workspace that holds nothing yet. */
function emptyWorkspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".workspace-kit") };
}

const ID = "12345678-1234-1234-1234-123456789abc";

const session = (): Session => ({
  name: "ada",
  crew: "ada",
  lead: true,
  harness: "codex",
  mode: "auto",
  state: "missing",
  conversation: id(1),
  cwd: "/repo",
  tmuxSession: "codex-fixture",
  marker: "fixture-marker",
});

/** The crew ada/tech with a Codex and a Claude session in one checkout, and ops without any. */
const crews = (root: string) => [
  crew(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  crew("ops", { cwd: root }),
];

test("orientation reports sender verification independently of its wake outcome", (t) => {
  const layout = emptyWorkspace(t);
  const session = {
    name: "recipient",
    harness: "claude" as Harness,
    conversation: "recipient-id",
  };
  const body = "Orientation fixture";
  const instructions = {
    path: join(layout.root, "instructions.md"),
    hash: createHash("sha256").update(body).digest("hex"),
  };
  writeFileSync(instructions.path, body);
  const id = orientationId(session, instructions);
  const receipt = (senderVerification: string) => ({
    message: { state: "sent", senderVerification },
    wake: { status: "refused" },
  });
  const ports: Ports = {
    ck: (root, args) => {
      assert.equal(root, layout.root);
      assert.deepEqual(args, [
        "msg",
        "send",
        "--session",
        session.name,
        "--key",
        orientationKey(session, instructions),
        "--body-file",
        instructions.path,
      ]);
      return { status: 0, stdout: JSON.stringify(receipt("unverified")) };
    },
  };
  const result = queueOrientation(ports, layout.root, session, instructions);
  assert.deepEqual(result, {
    id,
    state: "sent",
    senderVerification: "unverified",
    wake: "refused",
    handling: "unverified",
  });
});

test("orientation IDs are the message IDs Coordination Kit gives operator keys", () => {
  // Observed from Coordination Kit msg send --key at a plain shell.
  assert.equal(
    operatorMessageId("5e0c2b44-0000-5000-8000-000000000000"),
    "3f78f250-8bde-598f-8bc0-b759c20a2e88",
  );
});

test("Mistral startup orientation reports manual collection after an exact pending store receipt", () => {
  const session = {
    name: "kit",
    harness: "mistral" as const,
    conversation: ID,
  };
  const instructions = { path: "/workspace/brief", hash: "fixture" };
  const messageId = orientationId(session, instructions);
  const receipt = {
    id: messageId,
    to: "kit",
    state: "sent",
    senderVerification: "verified",
  };
  const result = (message: unknown, wake = "refused") =>
    queueOrientation(
      { ck: () => ({ status: 0, stdout: JSON.stringify({ message, wake: { status: wake } }) }) },
      "/workspace",
      session,
      instructions,
    );
  const sent = result(receipt);
  assert.equal(sent.state, "sent");
  assert.equal(sent.wake, "refused");
  assert.equal(sent.id, messageId);
  assert.equal(sent.senderVerification, "verified");
  assert.match(sent.nextAction ?? "", /msg inbox from the verified Mistral session/);
  assert.equal(result(receipt, "accepted").nextAction, undefined);
  assert.equal(result({ ...receipt, state: "closed" }).nextAction, undefined);
  for (const malformed of [
    { ...receipt, id: "other" },
    { ...receipt, state: "unknown" },
  ]) {
    const unavailable = result(malformed);
    assert.equal(unavailable.state, "unavailable");
    assert.match(unavailable.nextAction!, /instructions send/);
  }
});

test("orientation reuses its key and reports an ambiguous send with its cause", (t) => {
  const { ck, root, sent } = workspace(t, crews);
  const instructions = { hash: "instructions-hash", path: "/repo/instructions.md" };
  const ports: Ports = {
    env: { CODEX_THREAD_ID: id(1) },
    ck: (dir, args, env) => {
      assert.equal(env?.CODEX_THREAD_ID, undefined, "sends as the operator");
      return ck(dir, args, env);
    },
  };
  const first = queueOrientation(ports, root, session(), instructions);
  const second = queueOrientation(ports, root, session(), instructions);
  assert.equal(first.state, "sent");
  assert.equal(first.id, second.id);
  assert.deepEqual(sent[0], sent[1]);
  // Another session of the crew has its own message.
  const other = { ...session(), name: "ada-2", conversation: id(2) };
  assert.notEqual(queueOrientation(ports, root, other, instructions).id, first.id);
  const failing: Ports = { ck: () => ({ status: 1, stdout: "", stderr: "store locked" }) };
  assert.deepEqual(queueOrientation(failing, root, session(), instructions), {
    id: first.id,
    state: "unavailable",
    handling: "unverified",
    reason: "The store send outcome is unverified: coordination-kit msg send failed: store locked",
    nextAction: "Run workspace-kit instructions send --session ada",
  });
});

test("instructions state the facts, each kit's command, and the app and crew instructions", async (t) => {
  const { launches, root, run, sent, state } = workspace(t, crews);
  const documents = join(root, "docs/crews");
  mkdirSync(documents, { recursive: true });
  const app = "# Ada\n\nShare each fixture report.\n";
  const own = "# Tech\n\nReview each fixture release.\n";
  writeFileSync(join(documents, "ada.md"), app);
  writeFileSync(join(documents, "tech.md"), own);
  state.appInstructions = { ada: join(documents, "ada.md") };
  state.crews[0]!.instructions = join(documents, "tech.md");
  state.crews[0]!.codexNativeCwd = root;
  const { code, report } = await run(sessions, "instructions", "write", "ada/tech");
  assert.equal(code, 0);
  assert.equal(report.schema, 4);
  assert.deepEqual([launches(), sent], [[], []]);
  const [codex, claude] = report.sessions.map(({ instructions }: Session) =>
    readFileSync(instructions!.path, "utf8"),
  );
  const kit = join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js");
  const shared = [
    "Your work items: none.",
    "",
    "Kit versions: Coordination Kit 30.0.0.",
    `Coordination Kit, messages, questions and work items: node '${kit}' --root '${root}' help`,
    "Each command prints the next one.",
    "",
    `## App instructions: ${join(documents, "ada.md")}`,
    "",
    `Relative links in this section start from ${documents}.`,
    "",
    app,
    `## Crew instructions: ${join(documents, "tech.md")}`,
    "",
    `Relative links in this section start from ${documents}.`,
    "",
    own,
  ];
  assert.equal(
    codex,
    [
      `Session ada-tech of crew ada/tech, on codex.`,
      "You lead the crew: its messages come to you, unless they name another session or its item.",
      "Other sessions of the crew: ada-tech-2 (claude).",
      `Working directory: ${root}/ada`,
      "Permission mode: auto.",
      `The conversation's own directory is ${root}, which only groups it.`,
      ...shared,
    ].join("\n"),
  );
  assert.equal(
    claude,
    [
      `Session ada-tech-2 of crew ada/tech, on claude.`,
      "ada-tech leads the crew, and the crew's messages go there.",
      "Other sessions of the crew: ada-tech (codex, lead).",
      `Working directory: ${root}/ada`,
      "Permission mode: auto.",
      ...shared,
    ].join("\n"),
  );
});
