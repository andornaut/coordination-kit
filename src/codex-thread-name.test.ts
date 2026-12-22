import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import workspacePackage from "../package.json" with { type: "json" };
import { groupCodexThread, readCodexThreadGroup } from "./codex-grouping.ts";
import { projectCodexThreads } from "./codex-project.ts";
import {
  acceptKey,
  decodeFrames,
  encodeFrame,
  nameCodexThread,
  OPCODE,
  type Transport,
} from "./codex-thread-name.ts";

const socket = "/run/codex/control.sock";
const threadId = "019a0000-0000-7000-8000-000000000001";

type Reply = (message: Record<string, unknown>) => unknown[] | undefined;

/**
 * A control socket double: it answers the WebSocket upgrade, requires masked client frames and
 * answers each JSON-RPC request with the server frames REPLY returns. It records every client
 * message and frame opcode.
 */
function controlSocket(reply: Reply, options: { accept?: string } = {}) {
  const messages: Record<string, unknown>[] = [];
  const opcodes: number[] = [];
  let receive: (bytes: Buffer) => void = () => {};
  let upgraded = false;
  let pending: Buffer = Buffer.alloc(0);
  let closed = false;
  const send = (frames: unknown[]) => {
    // Deliver each reply in two chunks so the client must buffer partial frames.
    const bytes = Buffer.concat(
      frames.map((frame) =>
        Buffer.isBuffer(frame)
          ? frame
          : encodeFrame(OPCODE.text, Buffer.from(JSON.stringify(frame), "utf8")),
      ),
    );
    const middle = Math.floor(bytes.length / 2);
    queueMicrotask(() => {
      receive(bytes.subarray(0, middle));
      receive(bytes.subarray(middle));
    });
  };
  const transport: Transport = {
    write: (bytes) => {
      if (!upgraded) {
        const request = bytes.toString("latin1");
        const key = /Sec-WebSocket-Key: (\S+)/.exec(request)?.[1] ?? "";
        assert.match(request, /^GET \/ HTTP\/1\.1\r\n/);
        assert.match(request, /\r\nUpgrade: websocket\r\n/);
        assert.match(request, /\r\nSec-WebSocket-Version: 13\r\n\r\n$/);
        upgraded = true;
        const head = [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${options.accept ?? acceptKey(key)}`,
          "",
          "",
        ].join("\r\n");
        queueMicrotask(() => receive(Buffer.from(head, "latin1")));
        return;
      }
      assert.equal((bytes[1] ?? 0) & 0x80, 0x80, "client frames are masked");
      pending = Buffer.concat([pending, bytes]);
      const { frames, rest } = decodeFrames(pending);
      pending = rest;
      for (const frame of frames) {
        opcodes.push(frame.opcode);
        if (frame.opcode !== OPCODE.text) {
          continue;
        }
        const message = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
        messages.push(message);
        const frames = reply(message);
        if (frames) {
          send(frames);
        }
      }
    },
    listen: (data) => {
      receive = data;
    },
    close: () => {
      closed = true;
    },
  };
  return { transport, messages, opcodes, closed: () => closed };
}

test.each(["idle", "systemError"])(
  "groups an exact Codex conversation in state %s with bounded readback",
  async (type) => {
    const target = { threadId, cwd: "/checkout", nativeCwd: "/workspace" };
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
        () => {
          verifications++;
        },
      ),
      "set",
    );
    assert.equal(verifications, 2);
    assert.equal(readsAfterWrite, 2);
  },
);

test("defers Codex conversations in other states and refuses an unrelated checkout", async () => {
  const target = { threadId, cwd: "/checkout", nativeCwd: "/workspace" };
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
  mkdirSync(nativeCwd);
  mkdirSync(other);
  symlinkSync(nativeCwd, link);
  const target = { threadId, cwd: join(dir, "app"), nativeCwd };
  for (const [recorded, accepted] of [
    [join(dir, "old"), true],
    [link, true],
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
    const group = () => groupCodexThread(open, 1000, socket, target, () => {});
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

// Responses shaped like InitializeResponse and ThreadReadResponse of codex-cli 0.174's
// `codex app-server generate-json-schema`.
const initialized = {
  userAgent: "workspace-kit/0.174.0 (Linux; x86_64)",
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
    params: { clientInfo: { name: "workspace-kit", version: workspacePackage.version } },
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

const projectId = "019a0000-0000-7000-8000-000000000010";
const targets = [
  { threadId, cwd: "/ada" },
  { threadId: "019a0000-0000-7000-8000-000000000002", cwd: "/archie" },
  { threadId: "019a0000-0000-7000-8000-000000000003", cwd: "/chibi" },
];
const otherProjectId = "019a0000-0000-7000-8000-000000000011";
const previousProjects = [null, otherProjectId, projectId] as const;
const projectUserAgent = "workspace-kit/0.179.0 (Debian 12.0.0; x86_64) unknown (workspace-kit; 1)";

type NativeThread = { id: string; cwd: string; projectId: string | null };

function projectServer(overrides?: (message: Record<string, unknown>) => unknown[] | undefined) {
  const state = new Map<string, NativeThread>(
    targets.map(({ cwd, threadId }, index) => [
      threadId,
      { id: threadId, cwd, projectId: previousProjects[index] ?? null },
    ]),
  );
  const server = controlSocket((message) => {
    const override = overrides?.(message);
    if (override !== undefined) {
      return override;
    }
    const { id, method, params } = message;
    if (method === "initialize") {
      return [{ id, result: { ...initialized, userAgent: projectUserAgent } }];
    }
    if (method === "project/read") {
      assert.deepEqual(params, { projectId });
      return [{ id, result: { project: { id: projectId, name: "Fixture project" } } }];
    }
    if (method !== "thread/read" && method !== "thread/metadata/update") {
      return undefined;
    }
    const native = state.get((params as { threadId: string }).threadId)!;
    if (method === "thread/read") {
      assert.deepEqual(params, { threadId: native.id, includeTurns: false });
      return [{ id, result: { thread: native } }];
    }
    assert.deepEqual(params, { threadId: native.id, projectId });
    native.projectId = projectId;
    return [{ id, result: { thread: native } }];
  });
  return { ...server, state };
}

const readMessages = [
  {
    id: 1,
    method: "initialize",
    params: {
      clientInfo: { name: "workspace-kit", version: workspacePackage.version },
      capabilities: { experimentalApi: true },
    },
  },
  { method: "initialized" },
  { id: 2, method: "project/read", params: { projectId } },
  ...targets.map(({ threadId }, index) => ({
    id: index + 3,
    method: "thread/read",
    params: { threadId, includeTurns: false },
  })),
];

test("project check reports exact membership and mismatches without any write", async () => {
  const server = projectServer();
  const report = await projectCodexThreads(
    () => server.transport,
    1000,
    socket,
    projectId,
    targets,
    false,
    () => assert.fail("read-only project check attempted assignment"),
  );
  assert.deepEqual(report, {
    project: { id: projectId, name: "Fixture project" },
    threads: targets.map((target, index) => ({
      ...target,
      projectId: previousProjects[index],
      previousProjectId: previousProjects[index],
    })),
  });
  assert.deepEqual(server.messages, readMessages);
  assert.equal(server.closed(), true);
});

test("project assignment preflights every target, fences each needed update and verifies readback", async () => {
  const server = projectServer();
  const checkpoints: number[] = [];
  const report = await projectCodexThreads(
    () => server.transport,
    1000,
    socket,
    projectId,
    targets,
    true,
    () => {
      checkpoints.push(server.messages.length);
    },
  );
  assert.deepEqual(checkpoints, [readMessages.length, readMessages.length + 2]);
  assert.deepEqual(server.messages, [
    ...readMessages,
    {
      id: 6,
      method: "thread/metadata/update",
      params: { threadId: targets[0]!.threadId, projectId },
    },
    {
      id: 7,
      method: "thread/read",
      params: { threadId: targets[0]!.threadId, includeTurns: false },
    },
    {
      id: 8,
      method: "thread/metadata/update",
      params: { threadId: targets[1]!.threadId, projectId },
    },
    {
      id: 9,
      method: "thread/read",
      params: { threadId: targets[1]!.threadId, includeTurns: false },
    },
    {
      id: 10,
      method: "thread/read",
      params: { threadId: targets[2]!.threadId, includeTurns: false },
    },
  ]);
  assert.deepEqual(
    report.threads,
    targets.map((target, index) => ({
      ...target,
      projectId,
      previousProjectId: previousProjects[index],
    })),
  );
  assert.equal(server.closed(), true);

  const noOp = projectServer();
  const unchanged = await projectCodexThreads(
    () => noOp.transport,
    1000,
    socket,
    projectId,
    [targets[2]!],
    true,
    () => assert.fail("already assigned"),
  );
  assert.deepEqual(unchanged.threads, [{ ...targets[2], projectId, previousProjectId: projectId }]);
  assert.equal(noOp.messages.filter(({ method }) => method === "thread/metadata/update").length, 0);
});

test("project assignment rejects invalid input before opening the control socket", async () => {
  const open = () => assert.fail("malformed target opened the control socket");
  for (const [id, selection] of [
    ["", targets],
    ["  ", targets],
    ["not-a-project", targets],
    [projectId, [{ ...targets[0]!, threadId: "not-a-uuid" }]],
    [projectId, [{ ...targets[0]!, cwd: "relative" }]],
    [projectId, [targets[0]!, targets[0]!]],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      projectCodexThreads(open, 1000, socket, id, [...selection], true),
      /required|Invalid or repeated/,
    );
  }
});

test("project calls refuse unsupported server versions with no project or thread request", async () => {
  for (const userAgent of [
    undefined,
    "workspace-kit/0.179.00",
    "workspace-kit/0.179.0-rc.1",
    "workspace-kit/0.180.0",
    "codex-tui/0.179.00",
    "codex-tui/0.179.0-rc.1",
    "codex-tui/0.180.0",
    "other/0.179.0",
    "other workspace-kit/0.179.0",
  ]) {
    const server = projectServer(({ id, method }) =>
      method === "initialize" ? [{ id, result: { userAgent } }] : undefined,
    );
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      projectCodexThreads(() => server.transport, 1000, socket, projectId, targets, true),
      /qualified app-server 0.179.0/,
    );
    assert.deepEqual(server.messages, readMessages.slice(0, 2));
    assert.equal(server.closed(), true);
  }
});

test("project calls accept the qualified Codex TUI daemon originator", async () => {
  const server = projectServer(({ id, method }) =>
    method === "initialize"
      ? [{ id, result: { ...initialized, userAgent: "codex-tui/0.179.0 (Linux; x86_64)" } }]
      : undefined,
  );
  const result = await projectCodexThreads(
    () => server.transport,
    1000,
    socket,
    projectId,
    targets,
    false,
  );
  assert.deepEqual(server.messages, readMessages);
  assert.equal(result.project.id, projectId);
  assert.equal(server.closed(), true);
});

test("project and all thread preflight mismatches prevent every assignment", async () => {
  for (const invalid of [{ id: "other-project", name: "Fixture project" }, { id: projectId }]) {
    const server = projectServer(({ id, method }) =>
      method === "project/read" ? [{ id, result: { project: invalid } }] : undefined,
    );
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      projectCodexThreads(() => server.transport, 1000, socket, projectId, targets, true),
      /project\/read did not confirm/,
    );
    assert.deepEqual(server.messages, readMessages.slice(0, 3));
  }
  const good = { id: targets[1]!.threadId, cwd: targets[1]!.cwd, projectId: null };
  for (const [invalid, reason] of [
    [{ ...good, id: targets[0]!.threadId }, /did not confirm conversation/],
    [{ ...good, cwd: "/other" }, /cwd \/other differs from \/archie/],
    [{ ...good, projectId: undefined }, /invalid project assignment/],
    [{ ...good, projectId: "" }, /invalid project assignment/],
    [{ ...good, projectId: "not-a-project" }, /invalid project assignment/],
  ] as const) {
    const server = projectServer(({ id, method, params }) =>
      method === "thread/read" && (params as { threadId: string }).threadId === good.id
        ? [{ id, result: { thread: invalid } }]
        : undefined,
    );
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      projectCodexThreads(
        () => server.transport,
        1000,
        socket,
        projectId,
        targets,
        true,
        () => assert.fail("assignment before complete preflight"),
      ),
      reason,
    );
    assert.equal(
      server.messages.filter(({ method }) => method === "thread/metadata/update").length,
      0,
    );
    assert.equal(server.closed(), true);
  }
});

test("project assignment stops after an invalid readback or a registry refusal", async () => {
  const expected = { id: targets[0]!.threadId, cwd: targets[0]!.cwd, projectId };
  for (const [invalid, reason] of [
    [{ ...expected, id: targets[1]!.threadId }, /did not confirm conversation/],
    [{ ...expected, cwd: "/other" }, /cwd \/other differs from \/ada/],
    [{ ...expected, projectId: otherProjectId }, /project did not match after assignment/],
  ] as const) {
    const server = projectServer(({ id, method }) =>
      id === 7 && method === "thread/read" ? [{ id, result: { thread: invalid } }] : undefined,
    );
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      projectCodexThreads(() => server.transport, 1000, socket, projectId, targets, true),
      reason,
    );
    assert.equal(
      server.messages.filter(({ method }) => method === "thread/metadata/update").length,
      1,
    );
    assert.equal(server.closed(), true);
  }
  const lostNoOp = projectServer(({ id, method }) =>
    id === 10 && method === "thread/read"
      ? [
          {
            id,
            result: {
              thread: { id: targets[2]!.threadId, cwd: targets[2]!.cwd, projectId: otherProjectId },
            },
          },
        ]
      : undefined,
  );
  await assert.rejects(
    projectCodexThreads(() => lostNoOp.transport, 1000, socket, projectId, targets, true),
    /project did not match after assignment/,
  );
  assert.equal(
    lostNoOp.messages.filter(({ method }) => method === "thread/metadata/update").length,
    2,
  );

  const server = projectServer();
  const refused = new Error("registry changed");
  await assert.rejects(
    projectCodexThreads(
      () => server.transport,
      1000,
      socket,
      projectId,
      targets,
      true,
      () => {
        if (server.messages.length > readMessages.length) {
          throw refused;
        }
      },
    ),
    (error) => error === refused,
  );
  assert.equal(
    server.messages.filter(({ method }) => method === "thread/metadata/update").length,
    1,
  );
  assert.equal(server.closed(), true);
});

test("project assignment closes a silent control connection before writing", async () => {
  const server = controlSocket(({ id, method }) => {
    if (method === "initialize") {
      return [{ id, result: { userAgent: projectUserAgent } }];
    }
    if (method === "project/read") {
      return [{ id, result: { project: { id: projectId, name: "Fixture project" } } }];
    }
    return undefined;
  });
  await assert.rejects(
    projectCodexThreads(() => server.transport, 20, socket, projectId, targets, true),
    /no answer from the Codex control socket within 20 ms/,
  );
  assert.equal(
    server.messages.filter(({ method }) => method === "thread/metadata/update").length,
    0,
  );
  assert.equal(server.closed(), true);
});
