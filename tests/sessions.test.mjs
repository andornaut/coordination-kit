import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  orientationNativeProvider,
  withCoordinatorAdmission,
} from "../scripts/role-admission.mjs";
import {
  orientationId,
  queueOrientation,
  roleChannel,
  sendSelectedOrientation,
} from "../scripts/sessions.mjs";
import { main as start } from "../scripts/start.mjs";
import { readWorkspaceSettings } from "../scripts/workspace-settings.mjs";

function workspace(test) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.after(() => rmSync(root, { recursive: true }));
  return { root, varDir: join(root, ".coordination-kit") };
}

test("the launcher requires migration of old workspace settings", (t) => {
  const { root } = workspace(t);
  writeFileSync(join(root, "app-coordinator.json"), "{}");
  assert.throws(() => readWorkspaceSettings(root), /rename to workspace-kit\.json/);
});

test("an old admission pin requires requalification", async (t) => {
  const { root, varDir } = workspace(t);
  mkdirSync(varDir);
  writeFileSync(join(varDir, "app-coordinator-admission.json"), "{}");
  await assert.rejects(
    withCoordinatorAdmission(root, () => assert.fail("admission was bypassed")),
    /Requalify the App Coordinator admission pin/,
  );
});

test("session launch without a configured channel does not consult the MCP launcher", (t) => {
  const layout = workspace(t);
  const slot = { harness: "claude", id: "registered-conversation" };
  assert.equal(roleChannel(layout, true, slot), slot);
  const codex = { ...slot, harness: "codex" };
  assert.equal(roleChannel(layout, true, codex, "workspace-monitor"), codex);
  assert.throws(
    () => roleChannel(layout, true, slot, "workspace-monitor"),
    /Workspace Coordination Kit CLI/,
  );
});

function installMessagingFixture(layout) {
  const dependency = join(
    layout.root,
    "node_modules/@andornaut/coordination-kit",
  );
  const cli = join(dependency, "lib/entry.mjs");
  mkdirSync(join(dependency, "lib"), { recursive: true });
  writeFileSync(cli, "");
  writeFileSync(
    join(dependency, "package.json"),
    JSON.stringify({
      name: "@andornaut/coordination-kit",
      version: "12.5.0",
      bin: { "coordination-kit": "lib/entry.mjs" },
      exports: { "./build/registry": "./lib/registry.mjs" },
    }),
  );
  return cli;
}

test("configured channel binds the exact installed CLI and registered conversation", (t) => {
  const layout = workspace(t);
  const cli = installMessagingFixture(layout);
  const slot = { harness: "claude", id: "registered-conversation" };
  const server = "workspace-monitor";
  const ready = roleChannel(layout, true, slot, server);
  assert.equal(ready.channelServer, server);
  assert.deepEqual(JSON.parse(readFileSync(ready.channelConfig, "utf8")), {
    mcpServers: {
      [server]: {
        command: process.execPath,
        args: [
          cli,
          "--root",
          layout.root,
          "claude",
          "channel",
          "--conversation",
          slot.id,
        ],
      },
    },
  });
  assert.deepEqual(roleChannel(layout, false, slot, server), ready);
  assert.throws(
    () => roleChannel(layout, true, slot, "another-server"),
    /not an exact owned match/,
  );
});

test("orientation reports sender verification independently of its wake outcome", async (t) => {
  const layout = workspace(t);
  const cli = installMessagingFixture(layout);
  const slot = { role: "recipient", harness: "claude", id: "recipient-id" };
  const body = "Orientation fixture";
  const brief = {
    path: join(layout.root, "brief.md"),
    hash: createHash("sha256").update(body).digest("hex"),
  };
  writeFileSync(brief.path, body);
  const id = orientationId(slot, brief);
  const receipt = (senderVerification) => ({
    message: { state: "sent", senderVerification },
    wake: { status: "guarded" },
  });
  const result = queueOrientation(layout.root, slot, brief, (args) => {
    assert.deepEqual(args, [
      cli,
      "--root",
      layout.root,
      "msg",
      "send",
      id,
      "--to",
      slot.role,
      "--body-file",
      brief.path,
    ]);
    return receipt("unverified");
  });
  assert.deepEqual(result, {
    id,
    state: "sent",
    senderVerification: "unverified",
    wake: "guarded",
    handling: "unverified",
  });
  const selected = await sendSelectedOrientation(
    {
      sendOrientation(recipient, messageId, text) {
        assert.deepEqual([recipient, messageId, text], [slot, id, body]);
        return receipt("verified");
      },
    },
    slot,
    brief,
  );
  assert.deepEqual(selected, { ...result, senderVerification: "verified" });
});

test("admitted orientation checks the invoking conversation independently of the recipient", async () => {
  const recipient = { role: "recipient", harness: "claude", id: "recipient-id" };
  const caller = { role: "sender", harness: "codex", conversation: "sender-id" };
  const route = {
    role: recipient.role,
    harness: recipient.harness,
    conversation: recipient.id,
  };
  const provider = {
    witness: { caller, recipient: route, custody: "held" },
    current() {
      return this.witness;
    },
    async connect() {
      return this.witness.recipient;
    },
  };
  const verified = orientationNativeProvider(
    (slot, invoking) => {
      assert.equal(slot, recipient);
      assert.deepEqual(invoking, {
        harness: "codex",
        conversation: "sender-id",
      });
      assert.equal(Object.isFrozen(invoking), true);
      return provider;
    },
    recipient,
    { CODEX_THREAD_ID: caller.conversation },
  );
  assert.equal(verified.current(), provider.witness);
  assert.equal(await verified.connect(), route);
  provider.witness = { ...provider.witness, caller: route };
  assert.throws(
    () => verified.current(),
    /differs from the invoking conversation/,
  );
  const standalone = orientationNativeProvider(() => provider, recipient, {});
  assert.deepEqual(standalone.current(), { ...provider.witness, caller: null });
  assert.throws(
    () =>
      orientationNativeProvider(() => provider, recipient, {
        CODEX_THREAD_ID: "sender-id",
        CLAUDE_CODE_SESSION_ID: "another-sender",
      }),
    /Ambiguous invoking orientation conversation/,
  );
});

test("start passes the public role address to the nested session command", async (t) => {
  const layout = workspace(t);
  const registry = {
    revision: 4,
    harness: "codex",
    roles: {
      internal: { publicName: "workspace-coordinator" },
    },
  };
  const calls = [];
  const messages = [];
  const exit = await start(
    {
      loadLayout: () => ({ ...layout, config: { apps: {} } }),
      readRegistry: () => registry,
      readFile: () => "{}",
      sessions: ({ output }, args) => {
        calls.push(args);
        output(JSON.stringify({ slots: [{ role: args[2], state: "live" }] }));
      },
      output: (text) => messages.push(text),
    },
    ["--root", layout.root],
  );
  assert.equal(exit, 0);
  assert.deepEqual(calls, [
    ["resume", "--role", "workspace-coordinator", "--root", layout.root],
  ]);
  assert.match(messages[0], /^role workspace-coordinator\b/);
});
