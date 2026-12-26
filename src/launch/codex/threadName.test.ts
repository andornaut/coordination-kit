import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import workspacePackage from "../../../package.json" with { type: "json" };
import { controlSocket } from "../testing/controlSocket.ts";
import { groupCodexThread, readCodexThreadGroup, requireQualified } from "./grouping.ts";
import { decodeFrames, encodeFrame, nameCodexThread, OPCODE } from "./threadName.ts";

const socket = "/run/codex/control.sock";
const threadId = "019a0000-0000-7000-8000-000000000001";

test.each(["idle", "systemError"])(
  "groups an exact Codex conversation in state %s with bounded readback",
  async (type) => {
    const target = { threadId, cwd: "/checkout", nativeCwd: "/workspace", root: "/workspace" };
    let changed = false;
    let readsAfterWrite = 0;
    let verifications = 0;
    const fixture = controlSocket(({ id, method, params }) => {
      if (method === "initialize") {
        return [{ id, result: { userAgent: "codex-tui/0.179.0" } }];
      }
      if (method === "thread/read") {
        const cwd = changed && ++readsAfterWrite > 1 ? target.nativeCwd : target.cwd;
        return [
          {
            id,
            result: {
              thread: { id: threadId, cwd, source: "cli", projectId: null, status: { type } },
            },
          },
        ];
      }
      if (method === "thread/settings/update") {
        assert.deepEqual(params, { threadId, cwd: target.nativeCwd });
        changed = true;
        return [{ id, result: {} }];
      }
      return undefined;
    });
    assert.equal(
      await groupCodexThread(
        () => fixture.transport,
        1000,
        socket,
        target,
        async () => {
          verifications++;
        },
      ),
      "set",
    );
    assert.equal(verifications, 2);
    assert.equal(readsAfterWrite, 2);
  },
);

test("defers Codex conversations in other states and refuses an unrelated working directory", async () => {
  const target = { threadId, cwd: "/checkout", nativeCwd: "/workspace", root: "/workspace" };
  for (const [cwd, status] of [
    [target.cwd, { type: "active" }],
    [target.cwd, { type: "notLoaded" }],
    [target.cwd, { type: "later" }],
    [target.cwd, undefined],
    ["/", { type: "active" }],
  ] as const) {
    const fixture = controlSocket(({ id, method }) => {
      if (method === "initialize") {
        return [{ id, result: { userAgent: "codex-tui/0.179.0" } }];
      }
      if (method === "thread/read") {
        return [
          {
            id,
            result: {
              thread: {
                id: threadId,
                cwd,
                source: "cli",
                projectId: null,
                status,
              },
            },
          },
        ];
      }
      assert.notEqual(method, "thread/settings/update");
      return undefined;
    });
    const action = groupCodexThread(
      () => fixture.transport,
      1000,
      socket,
      target,
      () => {
        assert.fail("must not change the binding");
      },
    );
    if (cwd === target.cwd) {
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await action, "deferred");
    } else {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(action, /did not confirm the exact root conversation/);
    }
  }
});

test("groups a conversation that records the workspace root's earlier path", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-root-")));
  t.onTestFinished(() => rmSync(dir, { recursive: true }));
  const [nativeCwd, link, other] = [join(dir, "new"), join(dir, "link"), join(dir, "other")];
  // The thread began in the root when its app had one crew, and now belongs in its working directory.
  const root = join(dir, "root");
  mkdirSync(nativeCwd);
  mkdirSync(root);
  mkdirSync(other);
  symlinkSync(nativeCwd, link);
  const target = { threadId, cwd: join(dir, "app"), nativeCwd, root };
  for (const [recorded, accepted] of [
    [join(dir, "old"), true],
    [link, true],
    [root, true],
    [other, false],
    ["old", false],
  ] as const) {
    let cwd: string = recorded;
    const open = () =>
      controlSocket(({ id, method, params }) => {
        if (method === "initialize") {
          return [{ id, result: { userAgent: "codex-tui/0.179.0" } }];
        }
        if (method === "thread/settings/update") {
          assert.ok(accepted);
          ({ cwd } = params as { cwd: string });
          return [{ id, result: {} }];
        }
        const status = { type: "idle" };
        const thread = { id: threadId, cwd, source: "cli", projectId: null, status };
        return method === "thread/read" ? [{ id, result: { thread } }] : undefined;
      }).transport;
    const read = () => readCodexThreadGroup(open, 1000, socket, target);
    const group = () => groupCodexThread(open, 1000, socket, target, async () => {});
    if (accepted) {
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await read(), { directory: recorded, idle: true });
      // eslint-disable-next-line no-await-in-loop
      assert.equal(await group(), "set");
      assert.equal(cwd, nativeCwd);
    } else {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(read(), /did not confirm the exact root conversation/);
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(group(), /did not confirm the exact root conversation/);
    }
  }
});

test("refuses a thread that is not the exact root conversation, or that changes projects", async () => {
  const target = { threadId, cwd: "/checkout", nativeCwd: "/workspace", root: "/workspace" };
  const exact = { id: threadId, cwd: target.cwd, source: "cli", projectId: null };
  const group = (thread: (written: boolean) => object, verify: () => Promise<void>) => {
    let written = false;
    const open = () =>
      controlSocket(({ id, method }) => {
        if (method === "initialize") {
          return [{ id, result: { userAgent: "codex-tui/0.179.0" } }];
        }
        if (method === "thread/settings/update") {
          written = true;
          return [{ id, result: {} }];
        }
        const result = { thread: { ...thread(written), status: { type: "idle" } } };
        return method === "thread/read" ? [{ id, result }] : undefined;
      }).transport;
    return groupCodexThread(open, 1000, socket, target, verify);
  };
  for (const change of [
    { id: "019a0000-0000-7000-8000-000000000002" },
    { parentThreadId: threadId },
    { source: "subAgent" },
    { projectId: "project" },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      group(
        () => ({ ...exact, ...change }),
        () => assert.fail("must not change the binding"),
      ),
      /did not confirm the exact root conversation/,
      JSON.stringify(change),
    );
  }
  await assert.rejects(
    group(
      (written) => ({ ...exact, projectId: written ? threadId : null }),
      async () => {},
    ),
    /changed projects during grouping/,
  );
});

// Responses shaped like InitializeResponse and ThreadReadResponse of codex-cli 0.179's
// `codex app-server generate-json-schema`, with the fields that the client reads and a few more.
const initialized = {
  userAgent: "coordination-kit/0.179.0 (Linux; x86_64)",
  codexHome: "/home/user/.codex",
  platformFamily: "unix",
  platformOs: "linux",
};
const thread = (name: string | null) => ({
  thread: {
    id: threadId,
    sessionId: threadId,
    name,
    preview: "",
    ephemeral: false,
    cwd: "/ada",
    turns: [],
  },
});

function codexServer(name: string | null) {
  return controlSocket((message) => {
    const { id, method } = message;
    if (method === "initialize") {
      return [{ id, result: initialized }];
    }
    if (method === "thread/read") {
      // Notifications, server requests and pings arrive between requests and responses.
      return [
        { method: "thread/status/changed", params: { threadId } },
        { id: "server-1", method: "item/tool/requestUserInput", params: {} },
        encodeFrame(OPCODE.ping, Buffer.from("ping")),
        { id, result: thread(name) },
      ];
    }
    if (method === "thread/name/set") {
      return [{ id, result: {} }];
    }
    return undefined;
  });
}

// The client messages of ClientRequest (initialize, thread/read, thread/name/set) and
// ClientNotification (initialized) in the generated schema.
const handshake = [
  {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "coordination-kit", version: workspacePackage.version } },
  },
  { method: "initialized" },
  { id: 2, method: "thread/read", params: { threadId, includeTurns: false } },
];

test("a thread with another name gets the session name through thread/name/set", async () => {
  for (const current of [null, "old-name"]) {
    const server = codexServer(current);
    assert.equal(
      // eslint-disable-next-line no-await-in-loop
      await nameCodexThread(() => server.transport, 1000, socket, threadId, "ada-tech"),
      "set",
    );
    assert.deepEqual(server.messages, [
      ...handshake,
      { id: 3, method: "thread/name/set", params: { threadId, name: "ada-tech" } },
    ]);
    assert.ok(server.opcodes.includes(OPCODE.pong), "a ping is answered");
    assert.equal(server.closed(), true);
  }
});

test("a thread that already has the name is left alone", async () => {
  const server = codexServer("ada-tech");
  assert.equal(
    await nameCodexThread(() => server.transport, 1000, socket, threadId, "ada-tech"),
    "unchanged",
  );
  assert.deepEqual(server.messages, handshake);
  assert.equal(server.closed(), true);
});

test("a JSON-RPC error, a refused upgrade or silence rejects and closes the transport", async () => {
  const refusing = controlSocket(({ id, method }) =>
    method === "initialize"
      ? [{ id, result: initialized }]
      : method === "thread/read"
        ? [{ id, error: { code: -32600, message: `no rollout found for thread id ${threadId}` } }]
        : undefined,
  );
  await assert.rejects(
    nameCodexThread(() => refusing.transport, 1000, socket, threadId, "ada-tech"),
    /thread\/read failed: no rollout found for thread id/,
  );
  assert.equal(refusing.closed(), true);

  const impostor = controlSocket(() => undefined, { accept: "wrong" });
  await assert.rejects(
    nameCodexThread(() => impostor.transport, 1000, socket, threadId, "ada-tech"),
    /refused the WebSocket upgrade/,
  );

  const silent = controlSocket(() => undefined);
  await assert.rejects(
    nameCodexThread(() => silent.transport, 20, socket, threadId, "ada-tech"),
    /no answer from the Codex control socket within 20 ms/,
  );
  assert.equal(silent.closed(), true);
});

test("frames round-trip with 7-bit, 16-bit and 64-bit lengths, masked or not", () => {
  for (const length of [0, 125, 126, 65535, 65536]) {
    const payload = Buffer.alloc(length, 0x61);
    for (const mask of [undefined, Buffer.from([1, 2, 3, 4])]) {
      const frame = encodeFrame(OPCODE.text, payload, mask);
      const { frames, rest } = decodeFrames(Buffer.concat([frame, frame.subarray(0, 1)]));
      assert.equal(frames.length, 1);
      assert.equal(frames[0]?.fin, true);
      assert.equal(frames[0]?.opcode, OPCODE.text);
      assert.ok(frames[0]?.payload.equals(payload));
      assert.equal(rest.length, 1);
    }
  }
});

test("only the exact qualified app server is used", () => {
  for (const userAgent of [
    "coordination-kit/0.179.0 (Debian 12.0.0; x86_64) unknown (coordination-kit; 1)",
    "codex-tui/0.179.0 (Linux; x86_64)",
  ]) {
    requireQualified({ userAgent });
  }
  for (const userAgent of [
    undefined,
    "coordination-kit/0.179.00",
    "coordination-kit/0.179.0-rc.1",
    "coordination-kit/0.180.0",
    "codex-tui/0.180.0",
    "other/0.179.0",
    "other coordination-kit/0.179.0",
  ]) {
    assert.throws(() => requireQualified({ userAgent }), /qualified app-server 0.179.0/);
  }
});
