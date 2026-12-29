import assert from "node:assert/strict";

import { test } from "vitest";

import { controlSocket } from "../testing/controlSocket.ts";
import {
  archiveThread,
  createThread,
  interruptTurn,
  readBusy,
  readTrust,
  setThreadModel,
} from "./thread.ts";
import { CodexUnreachable, type Transport } from "./threadName.ts";

const socket = "/run/codex/control.sock";
const threadId = "019a0000-0000-7000-8000-000000000001";

const trust = (level: string) => ({ config: { projects: { "/ada": { trust_level: level } } } });

/** A control socket that answers each method with the result, or the error message, of GIVEN. */
function server(given: Record<string, (params: any) => object | string>) {
  return controlSocket(({ id, method, params }) => {
    if (method === "initialize") {
      return [{ id, result: { userAgent: "codex-tui/0.179.0" } }];
    }
    const reply = given[String(method)]?.(params);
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
      assert.deepEqual(params, {
        cwd: "/ada",
        model: "gpt",
        config: { model_reasoning_effort: "high" },
      });
      return { thread: { id: threadId } };
    },
    "thread/name/set": (params) => {
      assert.deepEqual(params, { threadId, name: "ada" });
      return {};
    },
    "thread/read": () => ({ thread: { id: threadId, cwd: "/ada" } }),
  });
  assert.equal(
    await createThread(() => fixture.transport, 1000, socket, "/ada", "ada", {
      effort: "high",
      model: "gpt",
    }),
    threadId,
  );
  assert.deepEqual(methods(fixture), ["thread/start", "thread/name/set", "thread/read"]);
  assert.ok(fixture.closed());
});

test("a thread takes the model and effort that are given for its later turns", async () => {
  const fixture = server({
    "thread/settings/update": (params) => {
      assert.deepEqual(params, { threadId, model: "gpt" });
      return {};
    },
  });
  await setThreadModel(() => fixture.transport, 1000, socket, threadId, { model: "gpt" });
  assert.deepEqual(methods(fixture), ["thread/settings/update"]);
  const refusing = server({ "thread/settings/update": () => "unknown model" });
  const refused = setThreadModel(() => refusing.transport, 1000, socket, threadId, {
    effort: "high",
  });
  await assert.rejects(refused, /unknown model/);
});

test("a conversation is archived, and one that is archived or gone already is no failure", async () => {
  const archive = async (reply: object | string) => {
    const fixture = server({
      "thread/archive": (params) => {
        assert.deepEqual(params, { threadId });
        return reply;
      },
    });
    await archiveThread(() => fixture.transport, 1000, socket, threadId);
    assert.deepEqual(methods(fixture), ["thread/archive"]);
  };
  await archive({});
  await archive(`no rollout found for thread id ${threadId}`);
  await assert.rejects(archive("the disk is full"), /thread\/archive failed: the disk is full/);
});

test("trust is read for exactly the directory, and recorded only when granted", async () => {
  const read = async (config: object, directory = "/ada") => {
    const fixture = server({ "config/read": () => config });
    const trusted = await readTrust(() => fixture.transport, 1000, socket, directory, false);
    assert.deepEqual(methods(fixture), ["config/read"]);
    return trusted;
  };
  assert.equal(await read(trust("trusted")), true);
  assert.equal(await read(trust("trusted"), "/ada/sub"), false);
  for (const config of [{ config: {} }, trust("untrusted"), {}]) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await read(config), false);
  }
  for (const keeps of [true, false]) {
    let level = "untrusted";
    const fixture = server({
      "config/read": () => trust(level),
      "config/value/write": (params) => {
        assert.deepEqual(params, {
          keyPath: 'projects."/ada".trust_level',
          value: "trusted",
          mergeStrategy: "upsert",
        });
        level = keeps ? "trusted" : level;
        return { status: "ok" };
      },
    });
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await readTrust(() => fixture.transport, 1000, socket, "/ada", true), keeps);
    assert.deepEqual(methods(fixture), ["config/value/write", "config/read"]);
  }
  for (const path of ['/a".b', "/a\\b", "/a\nb"]) {
    const fixture = server({});
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(
      readTrust(() => fixture.transport, 1000, socket, path, true),
      /cannot be recorded/,
    );
    assert.deepEqual(methods(fixture), []);
  }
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
      createThread(() => fixture.transport, 1000, socket, "/ada", "ada", {}),
      reason,
    );
  }
  const unnamed = server({ "thread/start": () => ({ thread: { id: "x" } }) });
  await assert.rejects(
    createThread(() => unnamed.transport, 1000, socket, "/ada", "ada", {}),
    /no conversation ID/,
  );
});

test("only a running turn is interrupted, and its end is awaited", async () => {
  const list = { "thread/loaded/list": () => ({ data: ["other", threadId], nextCursor: null }) };
  const absent = server({ "thread/loaded/list": () => ({ data: ["other"], nextCursor: null }) });
  assert.equal(await interruptTurn(() => absent.transport, 1000, socket, threadId), false);
  assert.deepEqual(methods(absent), ["thread/loaded/list"], "an unloaded conversation is not read");
  for (const type of ["idle", "systemError", "notLoaded"]) {
    const fixture = server({
      ...list,
      "thread/read": () => ({ thread: { id: threadId, status: { type } } }),
    });
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await interruptTurn(() => fixture.transport, 1000, socket, threadId), false);
    assert.deepEqual(methods(fixture), ["thread/loaded/list", "thread/read"]);
  }
  let readsAfter = -1;
  const fixture = server({
    ...list,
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
    ...list,
    "thread/read": () => ({ thread: { id: threadId, status: { type: "active" }, turns: [] } }),
  });
  await assert.rejects(
    interruptTurn(() => nameless.transport, 1000, socket, threadId),
    /names no running turn/,
  );
});

test("the app server is busy while one of its conversations runs a turn", async () => {
  const busy = (statuses: Record<string, string>, nextCursor: string | null = null) => {
    const { transport } = server({
      "thread/loaded/list": () => ({ data: Object.keys(statuses), nextCursor }),
      "thread/read": ({ threadId: id }) => ({ thread: { id, status: { type: statuses[id] } } }),
    });
    return readBusy(() => transport, 1000, socket);
  };
  assert.equal(await busy({ ada: "idle", bob: "active" }), true);
  assert.equal(await busy({ ada: "idle", bob: "notLoaded" }), false);
  assert.equal(await busy({}), false);
  assert.equal(await busy({ ada: "idle" }, "next"), true, "a further page can hold one");
});

test("no app server is not busy, and one that refuses the question is a failure", async () => {
  const absent: Transport = {
    close: () => {},
    listen: (_data, end) => queueMicrotask(() => end(new CodexUnreachable("proxy exited"))),
    write: () => {},
  };
  assert.equal(await readBusy(() => absent, 1000, socket), false);
  const refusing = server({ "thread/loaded/list": () => "overloaded" });
  await assert.rejects(
    readBusy(() => refusing.transport, 1000, socket),
    /overloaded/,
  );
});
