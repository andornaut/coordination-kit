import assert from "node:assert/strict";

import { test } from "vitest";

import { createThread, interruptTurn } from "./codex-thread.ts";
import { controlSocket } from "./testing/control-socket.ts";

const socket = "/run/codex/control.sock";
const threadId = "019a0000-0000-7000-8000-000000000001";

const trust = (level: string) => ({ config: { projects: { "/ada": { trust_level: level } } } });

/** A control socket that answers each method with the result, or the error message, of REPLIES. */
function server(given: Record<string, (params: any) => object | string>) {
  const replies = { "config/read": () => trust("trusted"), ...given };
  return controlSocket(({ id, method, params }) => {
    if (method === "initialize") {
      return [{ id, result: { userAgent: "codex-tui/0.179.0" } }];
    }
    const reply = (replies as typeof given)[String(method)]?.(params);
    if (reply === undefined) {
      return undefined;
    }
    return [typeof reply === "string" ? { id, error: { message: reply } } : { id, result: reply }];
  });
}
const methods = ({ messages }: ReturnType<typeof controlSocket>) =>
  messages.map(({ method }) => method).slice(2);

test("a new conversation is named and read back without a turn", async () => {
  const fixture = server({
    "thread/start": (params) => {
      assert.deepEqual(params, { cwd: "/ada" });
      return { thread: { id: threadId } };
    },
    "thread/name/set": (params) => {
      assert.deepEqual(params, { threadId, name: "ada" });
      return {};
    },
    "thread/read": () => ({ thread: { id: threadId, cwd: "/ada" } }),
  });
  assert.equal(
    await createThread(() => fixture.transport, 1000, socket, "/ada", "ada", false),
    threadId,
  );
  assert.deepEqual(methods(fixture), [
    "config/read",
    "thread/start",
    "thread/name/set",
    "thread/read",
  ]);
  assert.ok(fixture.closed());
});

test("no conversation is created in a directory that the user has not trusted", async () => {
  for (const config of [{ config: {} }, trust("untrusted"), {}]) {
    const fixture = server({ "config/read": () => config });
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      createThread(() => fixture.transport, 1000, socket, "/ada", "ada", false),
      /does not trust \/ada$/,
    );
    assert.deepEqual(methods(fixture), ["config/read"]);
  }
  // The user agreed, and Codex records the trust itself.
  const agreed = server({
    "config/read": () => trust("untrusted"),
    "thread/start": () => ({ thread: { id: threadId } }),
    "thread/name/set": () => ({}),
    "thread/read": () => ({ thread: { id: threadId, cwd: "/ada" } }),
  });
  assert.equal(
    await createThread(() => agreed.transport, 1000, socket, "/ada", "ada", true),
    threadId,
  );
});

test("a conversation that Codex does not save is a failure", async () => {
  for (const [read, reason] of [
    [() => "thread is not materialized yet", /not materialized/],
    [() => ({ thread: { id: threadId, cwd: "/other" } }), /did not save/],
  ] as [() => object | string, RegExp][]) {
    const fixture = server({
      "thread/start": () => ({ thread: { id: threadId } }),
      "thread/name/set": () => ({}),
      "thread/read": read,
    });
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      createThread(() => fixture.transport, 1000, socket, "/ada", "ada", false),
      reason,
    );
  }
  const unnamed = server({ "thread/start": () => ({ thread: { id: "x" } }) });
  await assert.rejects(
    createThread(() => unnamed.transport, 1000, socket, "/ada", "ada", false),
    /no conversation ID/,
  );
});

test("only a running turn is interrupted, and its end is awaited", async () => {
  for (const type of ["idle", "systemError", "notLoaded"]) {
    const fixture = server({
      "thread/read": () => ({ thread: { id: threadId, status: { type } } }),
    });
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await interruptTurn(() => fixture.transport, 1000, socket, threadId), false);
    assert.deepEqual(methods(fixture), ["thread/read"]);
  }
  let readsAfter = -1;
  const fixture = server({
    "thread/read": () => {
      const type = readsAfter >= 0 && ++readsAfter > 1 ? "idle" : "active";
      const turns = [
        { id: "t1", status: "completed" },
        { id: "t2", status: "inProgress" },
      ];
      return { thread: { id: threadId, status: { type }, turns } };
    },
    "turn/interrupt": (params) => {
      assert.deepEqual(params, { threadId, turnId: "t2" });
      readsAfter = 0;
      return {};
    },
  });
  assert.equal(await interruptTurn(() => fixture.transport, 2000, socket, threadId), true);
  assert.equal(readsAfter, 2);
  const nameless = server({
    "thread/read": () => ({ thread: { id: threadId, status: { type: "active" }, turns: [] } }),
  });
  await assert.rejects(
    interruptTurn(() => nameless.transport, 1000, socket, threadId),
    /names no running turn/,
  );
});
