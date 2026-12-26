import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { runInstruct } from "../sessions/instruct.ts";
import { operatorMessageId, queueStartupMessage } from "./startupInstructions.ts";
import { command } from "../testing/command.ts";
import { coordinationKit, crew } from "../testing/coordinationKit.ts";
import { id, workspace } from "../testing/workspace.ts";
import type { Ports, Session } from "../types.ts";

const instruct = command(runInstruct, "instruct");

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

/** The crew ada/tech with a Codex and a Claude session in one working directory, and ops without any. */
const crews = (root: string) => [
  crew(
    "ada/tech",
    { cwd: join(root, "ada") },
    { conversation: id(1) },
    { harness: "claude", conversation: id(2) },
  ),
  crew("ops", { cwd: root }),
];

test("the startup message reports sender verification independently of its wake outcome", (t) => {
  const { root, state } = workspace(t, crews);
  const path = join(root, "instructions.md");
  let sent: string[] = [];
  state.send = (args) => {
    sent = args;
    return {
      message: { state: "sent", senderVerification: "unverified" },
      wake: { status: "refused" },
    };
  };
  const instructions = { path, hash: "fixture" };
  const result = queueStartupMessage({ ck: coordinationKit(state) }, root, session(), instructions);
  const [key] = sent.splice(sent.indexOf("--key") + 1, 1);
  assert.deepEqual(sent, ["msg", "send", "--session", "ada", "--key", "--body-file", path]);
  // Without an ID in the receipt it is the one that Coordination Kit gives this key.
  assert.deepEqual(result, {
    id: operatorMessageId(key!),
    state: "sent",
    senderVerification: "unverified",
    wake: "refused",
  });
});

test("startup message IDs are the message IDs Coordination Kit gives operator keys", () => {
  // Observed from Coordination Kit msg send --key at a plain shell.
  assert.equal(
    operatorMessageId("5e0c2b44-0000-5000-8000-000000000000"),
    "3f78f250-8bde-598f-8bc0-b759c20a2e88",
  );
});

test("the startup message of a Vibe session reports manual collection after an exact pending store receipt", () => {
  const session = {
    name: "kit",
    harness: "vibe" as const,
    conversation: ID,
  };
  const instructions = { path: "/workspace/brief", hash: "fixture" };
  const receipt = {
    to: "kit",
    state: "sent",
    senderVerification: "verified",
  };
  const result = (message: object, wake = "refused") =>
    queueStartupMessage(
      {
        ck: (_root, args) => {
          const id = operatorMessageId(args[args.indexOf("--key") + 1]!);
          const reply = { message: { id, ...message }, wake: { status: wake } };
          return { status: 0, stdout: JSON.stringify(reply) };
        },
      },
      "/workspace",
      session,
      instructions,
    );
  const sent = result(receipt);
  assert.equal(sent.state, "sent");
  assert.equal(sent.wake, "refused");
  assert.equal(sent.senderVerification, "verified");
  assert.match(sent.nextAction ?? "", /tell the session to run coordination-kit msg inbox/);
  assert.equal(result(receipt, "accepted").nextAction, undefined);
  assert.equal(result({ ...receipt, state: "closed" }).nextAction, undefined);
  const unverified = result({ ...receipt, id: "other" });
  assert.deepEqual([unverified.state, unverified.nextAction], ["unverified", undefined]);
});

test("a send that reports no stored message is not taken for sent", () => {
  for (const harness of ["claude", "vibe"] as const) {
    for (const message of [undefined, {}, { state: "unknown" }]) {
      const { reason, state } = queueStartupMessage(
        { ck: () => ({ status: 0, stdout: JSON.stringify({ message }) }) },
        "/workspace",
        { name: "kit", harness, conversation: ID },
        { path: "/workspace/brief", hash: "fixture" },
      );
      assert.equal(state, "unverified");
      assert.match(reason ?? "", /did not report a stored message/);
    }
  }
});

test("the startup message reuses its key and reports an ambiguous send with its cause", (t) => {
  const { ck, root, sent } = workspace(t, crews);
  const instructions = { hash: "instructions-hash", path: "/repo/instructions.md" };
  const ports: Ports = {
    env: { CODEX_THREAD_ID: id(1) },
    ck: (dir, args, env) => {
      assert.equal(env?.CODEX_THREAD_ID, undefined, "sends as the operator");
      return ck(dir, args, env);
    },
  };
  const first = queueStartupMessage(ports, root, session(), instructions);
  const second = queueStartupMessage(ports, root, session(), instructions);
  assert.equal(first.state, "sent");
  assert.equal(first.id, second.id);
  assert.deepEqual(sent[0], sent[1]);
  // Another session of the crew has its own message.
  const other = { ...session(), name: "ada-2", conversation: id(2) };
  assert.notEqual(queueStartupMessage(ports, root, other, instructions).id, first.id);
  const failing: Ports = { ck: () => ({ status: 1, stdout: "", stderr: "store locked" }) };
  assert.deepEqual(queueStartupMessage(failing, root, session(), instructions), {
    id: first.id,
    state: "unverified",
    reason:
      "It is unknown whether the message was stored: coordination-kit msg send failed: store locked",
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
  const { code, report } = await run(instruct, "ada/tech");
  // It writes the instructions also of a session that is not live, and sends them only to a live one.
  assert.equal(code, 1);
  assert.equal(report.schema, 6);
  assert.deepEqual([launches(), sent], [[], []]);
  const [codex, claude] = report.sessions.map(({ instructions }: Session) =>
    readFileSync(instructions!.path, "utf8"),
  );
  const kit = join(root, "node_modules/@andornaut/coordination-kit/dist/cli.js");
  const shared = [
    "Your work items: none.",
    "",
    `Coordination Kit, messages, questions and work items: node '${kit}' --root '${root}' help`,
    `For the rules of your work, run npm --prefix '${root}' exec -- coordination-kit ` +
      `crew join --instructions --root '${root}', now and after a context compaction.`,
    "When the user asks for the status, or what is live, in progress or next, run " +
      `npm --prefix '${root}' exec -- workspace-kit status ada --root '${root}', and for how to report it, ` +
      `npm --prefix '${root}' exec -- workspace-kit status --instructions --root '${root}'.`,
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
      "Session ada-tech of crew ada/tech, on codex. It has joined the crew: do not run crew join.",
      "You lead the crew: its messages come to you, unless they name another session or its item.",
      "Other sessions of the crew: ada-tech-2 (claude).",
      `Working directory: ${root}/ada`,
      "Permission mode: auto.",
      `The Codex app lists this conversation under ${root}. Work only in the working directory.`,
      ...shared,
    ].join("\n"),
  );
  assert.equal(
    claude,
    [
      "Session ada-tech-2 of crew ada/tech, on claude. It has joined the crew: do not run crew join.",
      "ada-tech leads the crew, and the crew's messages go there.",
      "Other sessions of the crew: ada-tech (codex, lead).",
      `Working directory: ${root}/ada`,
      "Permission mode: auto.",
      ...shared,
    ].join("\n"),
  );
});
