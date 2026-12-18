import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import * as durable from "../../core/files/durable.ts";
import { type CodexQueueProof, codexQueueTransport, queueTextSha256 } from "./queue.ts";
import { type RpcClient, RpcError } from "./rpc.ts";

type NativeMessage = Parameters<ReturnType<typeof codexQueueTransport>["send"]>[1];
type QueueGuards = NonNullable<Parameters<typeof codexQueueTransport>[0]["guards"]>;

/** Send through a transport connected to `client`; without guards it keeps the message local. */
function send(client: RpcClient, path: string, value: NativeMessage, guards?: QueueGuards) {
  return codexQueueTransport(
    guards === undefined
      ? { connect: async () => client }
      : { canConnect: () => true, connect: async () => client, guards },
  ).send(path, value);
}

const message: NativeMessage = {
  requestId: "stable-request",
  recipient: "00000000-0000-4000-8000-000000000001",
  text: " exact\nmessage \n",
};
const clear: QueueGuards = { beforeAdd: async () => ({ status: "clear" }) };
function fixture(add?: (params: unknown) => unknown) {
  const path = join(mkdtempSync(join(tmpdir(), "queue-transport-")), "receipt.json");
  const calls: string[] = [];
  let entries: unknown[] = [];
  let child = false;
  const client: RpcClient = {
    close() {},
    async call(method, params) {
      calls.push(method);
      if (method === "thread/read") {
        return {
          thread: { id: message.recipient, parentThreadId: child ? "parent" : null, source: "cli" },
        };
      }
      if (method === "thread/queue/list") {
        return { data: entries };
      }
      if (method === "thread/queue/add") {
        expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
          status: "sending",
          text: message.text,
        });
        const submission = {
          id: "native-queue-id",
          clientUserMessageId: message.requestId,
          input: [{ type: "text", text: message.text, text_elements: [] }],
        };
        entries = [submission];
        return add === undefined ? { queuedSubmission: submission } : add(params);
      }
      throw new Error("unexpected native method");
    },
  };
  return {
    path,
    calls,
    client,
    child: () => {
      child = true;
    },
    entries: (value: unknown[]) => {
      entries = value;
    },
  };
}

describe("guarded native queue transport", () => {
  it("reports a failed pre-send receipt write as unavailable without native add", async () => {
    const f = fixture();
    const spy = vi.spyOn(durable, "writeJsonDurable").mockImplementation(() => {
      throw new Error("prewrite failed");
    });
    try {
      expect((await send(f.client, f.path, message, clear)).status).toBe("unavailable");
      expect(f.calls).not.toContain("thread/queue/add");
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves uncertainty for a corrupt previous receipt without native input", async () => {
    const f = fixture();
    writeFileSync(f.path, "invalid JSON");
    expect((await send(f.client, f.path, message, clear)).status).toBe("ambiguous");
    expect(f.calls).toEqual([]);
  });

  it("blocks locally without connecting or probing by default, and honours fresh HOLD clearance", async () => {
    const f = fixture();
    let connections = 0;
    const transport = codexQueueTransport({
      connect: async () => {
        connections++;
        return f.client;
      },
    });
    expect((await transport.send(f.path, message)).status).toBe("blocked");
    expect(transport.capability).toBe("guard-required");
    expect(
      (
        await codexQueueTransport({
          connect: async () => {
            connections++;
            return f.client;
          },
          guards: clear,
          canConnect: () => false,
        }).send(f.path, message)
      ).status,
    ).toBe("blocked");
    expect(connections).toBe(0);
    expect((await send(f.client, f.path, message)).status).toBe("blocked");
    expect(f.calls).toEqual([]);
    let guards = 0;
    expect(
      (
        await send(f.client, f.path, message, {
          beforeAdd: async () => ({ status: ++guards === 1 ? "clear" : "blocked" }),
        })
      ).status,
    ).toBe("blocked");
    expect(f.calls).toEqual(["thread/read"]);
  });

  it("persists exact binding before add and accepts only the schema's exact queued submission", async () => {
    const f = fixture((params) => {
      expect(params).toEqual({
        threadId: message.recipient,
        clientUserMessageId: message.requestId,
        input: [{ type: "text", text: message.text, text_elements: [] }],
      });
      return {
        queuedSubmission: {
          id: "q",
          clientUserMessageId: message.requestId,
          input: [{ type: "text", text: message.text }],
        },
      };
    });
    expect(await send(f.client, f.path, message, clear)).toMatchObject({
      status: "accepted",
      queueId: "q",
    });
    expect((await send(f.client, f.path, { ...message, text: "changed" }, clear)).status).toBe(
      "blocked",
    );
    expect((await send(f.client, f.path, message, clear)).status).toBe("accepted");
    expect(f.calls).toEqual(["thread/read", "thread/queue/add"]);
  });

  it.each(["accepted", "rejected", "unsupported"] as const)(
    "uses the exact %s proof for the same request after the loose receipt disappears",
    async (status) => {
      const f = fixture(
        status === "accepted"
          ? undefined
          : () => {
              throw new RpcError({
                code: status === "unsupported" ? -32601 : -32000,
                message: "refused",
              });
            },
      );
      const first = await send(f.client, f.path, message, clear);
      const receiptSha256 = createHash("sha256").update(readFileSync(f.path)).digest("hex");
      expect(first).toMatchObject({ receiptSha256, status });
      const binding = {
        receiptSha256,
        recipient: message.recipient,
        textSha256: queueTextSha256(message.text),
      };
      const proof: CodexQueueProof =
        status === "accepted"
          ? { ...binding, queueId: "native-queue-id", status }
          : { ...binding, status };
      unlinkSync(f.path);
      const readTerminalProof = vi.fn(() => proof);
      const transport = codexQueueTransport({
        canConnect: () => true,
        connect: async () => f.client,
        guards: clear,
        readTerminalProof,
      });
      const before = [...f.calls];
      expect(await transport.send(f.path, message)).toEqual({
        receiptSha256,
        requestId: message.requestId,
        status,
        ...(status === "accepted" ? { queueId: "native-queue-id" } : {}),
      });
      expect(readTerminalProof).toHaveBeenCalledExactlyOnceWith(message.requestId);
      expect(existsSync(f.path)).toBe(false);
      expect(f.calls).toEqual(before);
    },
  );

  it("withholds add when terminal proof lookup fails or the exact binding differs", async () => {
    const f = fixture();
    const proof: CodexQueueProof = {
      receiptSha256: "0".repeat(64),
      recipient: message.recipient,
      status: "rejected",
      textSha256: queueTextSha256(message.text),
    };
    const readTerminalProof = vi.fn(() => proof);
    const transport = codexQueueTransport({
      canConnect: () => true,
      connect: async () => f.client,
      guards: clear,
      readTerminalProof,
    });
    expect((await transport.send(f.path, { ...message, text: "changed" })).status).toBe(
      "ambiguous",
    );
    expect(
      (
        await transport.send(f.path, {
          ...message,
          recipient: "00000000-0000-4000-8000-000000000002",
        })
      ).status,
    ).toBe("ambiguous");
    readTerminalProof.mockImplementation(() => {
      throw new Error("journal read unavailable");
    });
    expect((await transport.send(f.path, message)).status).toBe("ambiguous");
    expect(f.calls).toEqual([]);
    expect(existsSync(f.path)).toBe(false);
  });

  it("hashes an existing terminal receipt as written and fails closed when a new receipt drifts", async () => {
    const f = fixture();
    const copy = `  ${JSON.stringify({
      clientUserMessageId: message.requestId,
      recipient: message.recipient,
      status: "unsupported",
      text: message.text,
    })}`;
    writeFileSync(f.path, copy);
    expect(await send(f.client, f.path, message, clear)).toMatchObject({
      receiptSha256: createHash("sha256").update(copy).digest("hex"),
      status: "unsupported",
    });
    expect(f.calls).toEqual([]);
    unlinkSync(f.path);
    const write = durable.writeDurable;
    const spy = vi.spyOn(durable, "writeDurable").mockImplementation((path, bytes) => {
      write(path, bytes);
      writeFileSync(path, "changed");
    });
    try {
      expect((await send(f.client, f.path, message, clear)).status).toBe("ambiguous");
      expect(f.calls.filter((method) => method === "thread/queue/add")).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("reconciles a lost reply by client ID and exact input without adding twice", async () => {
    const f = fixture(() => {
      throw new Error("lost reply");
    });
    expect((await send(f.client, f.path, message, clear)).status).toBe("ambiguous");
    expect((await send(f.client, f.path, message, clear)).status).toBe("accepted");
    expect(f.calls.filter((method) => method === "thread/queue/add")).toHaveLength(1);
  });

  it.each(["blocked", "sending"])(
    "preserves lost-response ambiguity when %s clearance prevents reconciliation",
    async (mode) => {
      const f = fixture(() => {
        throw new Error("lost reply");
      });
      expect((await send(f.client, f.path, message, clear)).status).toBe("ambiguous");
      if (mode === "sending") {
        const state = JSON.parse(readFileSync(f.path, "utf8"));
        writeFileSync(f.path, JSON.stringify({ ...state, status: "sending" }));
      }
      const before = [...f.calls];
      const guards: QueueGuards | undefined =
        mode === "sending" ? undefined : { beforeAdd: async () => ({ status: "blocked" }) };
      expect((await send(f.client, f.path, message, guards)).status).toBe("ambiguous");
      expect(JSON.parse(readFileSync(f.path, "utf8")).status).toBe("ambiguous");
      let connections = 0;
      const transport = codexQueueTransport({
        connect: async () => {
          connections++;
          return f.client;
        },
        guards: clear,
        canConnect: () => false,
      });
      expect((await transport.send(f.path, message)).status).toBe("ambiguous");
      expect(connections).toBe(0);
      expect(
        (
          await codexQueueTransport({
            connect: async () => {
              throw new Error("connect failed");
            },
            guards: clear,
            canConnect: () => true,
          }).send(f.path, message)
        ).status,
      ).toBe("ambiguous");
      expect(f.calls).toEqual(before);
      expect(f.calls.filter((method) => method === "thread/queue/add")).toHaveLength(1);
    },
  );

  it("retains ambiguity for absent or changed queue entries and rejects workers without input", async () => {
    const f = fixture(() => {
      throw new Error("lost reply");
    });
    await send(f.client, f.path, message, clear);
    f.entries([]);
    expect((await send(f.client, f.path, message, clear)).status).toBe("ambiguous");
    f.entries([
      {
        id: "q",
        clientUserMessageId: message.requestId,
        input: [{ type: "text", text: "changed" }],
      },
    ]);
    expect((await send(f.client, f.path, message, clear)).status).toBe("ambiguous");
    expect(f.calls.filter((method) => method === "thread/queue/add")).toHaveLength(1);
    const worker = fixture();
    worker.child();
    expect((await send(worker.client, worker.path, message, clear)).status).toBe("blocked");
    expect(worker.calls).toEqual(["thread/read"]);
  });

  it.each([-32601, -32000])(
    "reports native refusal %s without raw details or retries",
    async (code) => {
      const f = fixture(() => {
        throw new RpcError({ code, message: "private diagnostic" });
      });
      const outcome = await send(f.client, f.path, message, clear);
      expect(outcome.status).toBe(code === -32601 ? "unsupported" : "rejected");
      expect(outcome.diagnostic).toMatchObject({
        stage: "native-send",
        category: "rpc-refusal",
        classification: "native-rejected",
        method: "thread/queue/add",
        rpcCode: code,
      });
      expect(JSON.stringify(outcome)).not.toContain("private diagnostic");
      await send(f.client, f.path, message, clear);
      expect(f.calls.filter((method) => method === "thread/queue/add")).toHaveLength(1);
    },
  );
});

it("distinguishes a rejected read-only native guard RPC from an input submission", async () => {
  const f = fixture();
  const client: RpcClient = {
    close() {},
    async call(method) {
      if (method === "thread/read") {
        throw new RpcError({ code: -32000, message: "private-fixture-read-error" }, method);
      }
      throw new Error("must not add");
    },
  };
  const outcome = await send(client, f.path, message, clear);
  expect(outcome).toMatchObject({
    status: "unavailable",
    diagnostic: {
      stage: "question-guard",
      category: "rpc-refusal",
      classification: "native-rejected",
      method: "thread/read",
      rpcCode: -32000,
    },
  });
  expect(JSON.stringify(outcome)).not.toContain("private-fixture");
});

describe("native queue transport failures", () => {
  it("keeps a queue response for another request ambiguous and never adds again", async () => {
    const f = fixture(() => ({
      queuedSubmission: {
        clientUserMessageId: "other-request",
        id: "q",
        input: [{ text: message.text, type: "text" }],
      },
    }));
    expect(await send(f.client, f.path, message, clear)).toMatchObject({
      reason: "queue response binding or payload mismatch; do not resend",
      status: "ambiguous",
    });
    expect(JSON.parse(readFileSync(f.path, "utf8")).status).toBe("ambiguous");
    expect(f.calls.filter((method) => method === "thread/queue/add")).toHaveLength(1);
  });

  it.each([
    [
      "a transport error",
      new Error("refused"),
      { category: "transport-unavailable", classification: "unavailable" },
    ],
    [
      "a native refusal",
      new RpcError({ code: -32000, message: "private-fixture-connect" }),
      { category: "rpc-refusal", classification: "native-rejected", rpcCode: -32000 },
    ],
  ])(
    "reports a connect failure from %s as unavailable at the connection stage",
    async (_name, error, diagnostic) => {
      const f = fixture();
      const outcome = await codexQueueTransport({
        canConnect: () => true,
        connect: async () => {
          throw error;
        },
        guards: clear,
      }).send(f.path, message);
      expect(outcome).toMatchObject({
        diagnostic: { ...diagnostic, stage: "connection" },
        reason: "transport unavailable",
        status: "unavailable",
      });
      expect(JSON.stringify(outcome)).not.toContain("private-fixture");
      expect(existsSync(f.path)).toBe(false);
    },
  );

  it("blocks when a clearance guard throws, before or after the recipient read", async () => {
    const f = fixture();
    const failing = (failAt: number): QueueGuards => {
      let calls = 0;
      return {
        beforeAdd: async () => {
          if (++calls === failAt) {
            throw new Error("guard failed");
          }
          return { status: "clear" };
        },
      };
    };
    const guard = { category: "unknown", classification: "guarded", stage: "question-guard" };
    expect(await send(f.client, f.path, message, failing(1))).toMatchObject({
      diagnostic: guard,
      status: "blocked",
    });
    expect(f.calls).toEqual([]);
    expect(await send(f.client, f.path, message, failing(2))).toMatchObject({
      diagnostic: guard,
      status: "blocked",
    });
    expect(f.calls).toEqual(["thread/read"]);
  });

  it("reports a recipient read that fails without a native refusal as unavailable", async () => {
    const f = fixture();
    const client: RpcClient = {
      close() {},
      async call() {
        throw new Error("socket closed");
      },
    };
    expect(await send(client, f.path, message, clear)).toMatchObject({
      diagnostic: {
        category: "history-unavailable",
        classification: "unavailable",
        method: "thread/read",
        stage: "question-guard",
      },
      status: "unavailable",
    });
  });
});
