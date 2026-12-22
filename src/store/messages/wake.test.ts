import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { writeChannelStatus } from "../../adapters/claude/channelStatus.ts";
import { wakeFilePath } from "../../adapters/claude/wakeFile.ts";
import { codexQueueTransport } from "../../adapters/codex/queue.ts";
import { NativeTimeout, RpcError } from "../../adapters/codex/rpc.ts";
import type { Clock } from "../../core/clock.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../../core/configuration/workspaceWake.ts";
import { holdLock, lockIsFree } from "../../core/files/lock.ts";
import { sha256Hex } from "../../core/ids.ts";
import { TEST_CLOCK, TEST_CONTEXT, TEST_NOW } from "../../core/testFixtures.ts";
import { updateRegistry } from "../../registry/store.ts";
import { collectStatus } from "../../status/collect.ts";
import { Store, storeRoot } from "../db.ts";
import { openQuestion, setHold } from "../decisions/questions.ts";
import { ART, COORDINATOR, fakeCodex, storeFixture, TECH } from "../testStore.ts";
import { codexWakeProof } from "./codexWakeProof.ts";
import { readInbox, sendMessage } from "./messages.ts";
import { keyedMessageId, storePeek, storePeekMessage, storeSend } from "./service.ts";
import {
  ABANDONED_CLAIM_MS,
  claimedCodexWakeText,
  type WakePorts,
  wakeRecipient,
  wakeState,
} from "./wake.ts";
import { messageWake, staleChannels } from "./wakeEvidence.ts";

const SENDER = { nativeId: "00000000-0000-4000-8000-0000000000c1", role: "game-coordinator" };
const TECH_ROLE = "archies-dog-walks/tech";
const ART_ROLE = "archies-dog-walks/art";
const CURRENT_NOTICE =
  "Coordination Kit notice: run `coordination-kit msg inbox`, act on requests within your " +
  "authority and ask the user only for their decisions.";
const SECRET_BODY = "Private body that must never reach a native transport.\n";

it("wakes an exact composed app binding with the shared Codex directory", async () => {
  const role = "game-kit";
  const { layout, root } = storeFixture((roles) => {
    roles[role] = { conversations: { codex: ART }, harness: "codex", ownership: "active" };
    delete roles[ART_ROLE];
  });
  const store = Store.forLayout(TEST_CONTEXT, layout);
  const fake = fakeCodex(ART);
  const client = {
    async call(method: string, params: unknown) {
      const reply = await fake.client.call(method, params);
      return method === "thread/read"
        ? { thread: { ...(reply as { thread: object }).thread, cwd: root } }
        : reply;
    },
    close: () => fake.client.close(),
  };
  try {
    sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(1), to: role });
    expect(
      await wakeRecipient({ env: {}, layout, ports: { connect: async () => client }, store }, role),
    ).toMatchObject({ status: "accepted" });
    expect(fake.adds()).toHaveLength(1);
    expect(fake.calls.some(({ method }) => method === "thread/list")).toBe(false);
  } finally {
    store.close();
  }
});

/** The wake file's parsed contents. */
function onDisk(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function setup(ports: WakePorts = {}, clock: Clock = TEST_CLOCK) {
  const fixture = storeFixture();
  const store = Store.forLayout({ ...TEST_CONTEXT, clock }, fixture.layout);
  let n = 0;
  const send = async (to: string) => {
    n++;
    sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(n), to });
    return wakeRecipient({ env: {}, layout: fixture.layout, ports, store }, to);
  };
  const wakes = () =>
    [...store.index.rows("wakes")]
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map(({ count, detail, harness, outcome, role }) => ({
        count,
        detail,
        harness,
        outcome,
        role,
      }));
  return { ...fixture, send, store, wakes };
}

describe("wakes behind an accepted wake", () => {
  const OTHER = { nativeId: ART, role: ART_ROLE };

  it("coalesces a covered sender and wakes again for a new one", async () => {
    const { layout, send, store, wakes } = setup();
    const context = { env: {}, layout, store };
    const path = wakeFilePath(layout, TECH_ROLE);
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    const first = wakeState(store, TECH_ROLE).outstanding!;
    expect(await send(TECH_ROLE)).toEqual({ status: "coalesced", wake: first });
    // Another sender's original gets its own wake while the first is still outstanding.
    sendMessage(store, OTHER, { body: SECRET_BODY, id: uuid(90), to: TECH_ROLE });
    const second = await wakeRecipient(context, TECH_ROLE);
    expect(second).toMatchObject({ status: "accepted" });
    expect(wakeState(store, TECH_ROLE).outstanding).toBe(second.wake);
    expect(onDisk(path)).toMatchObject({ count: 3, seq: 2 });
    expect(messageWake(store, uuid(90), TECH_ROLE, "sent")).toMatchObject({
      outcome: "accepted",
      reason: null,
      wake: second.wake,
    });
    // Both senders are now covered, so either coalesces.
    sendMessage(store, OTHER, { body: SECRET_BODY, id: uuid(91), to: TECH_ROLE });
    expect(await wakeRecipient(context, TECH_ROLE)).toEqual({
      status: "coalesced",
      wake: second.wake,
    });
    expect(messageWake(store, uuid(91), TECH_ROLE, "sent")).toMatchObject({
      outcome: "coalesced",
      reason: "prior-wake-outstanding",
    });
    expect(await send(TECH_ROLE)).toEqual({ status: "coalesced", wake: second.wake });
    readInbox(store, { nativeId: TECH, role: TECH_ROLE });
    expect(wakeState(store, TECH_ROLE)).toEqual({ outstanding: null, pending: false });
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    expect(wakes().map(({ outcome }) => outcome)).toEqual(["accepted", "accepted", "accepted"]);
  });

  it("guards wakes for a channel server older than the installed package", async () => {
    const { layout, send, store, wakes } = setup();
    const installed = join(layout.root, "installed");
    const entry = join(installed, "dist", "cli.js");
    mkdirSync(join(installed, "dist"), { recursive: true });
    writeFileSync(entry, "// cli\n");
    const install = (version: string) =>
      writeFileSync(join(installed, "package.json"), JSON.stringify({ version }));
    const serve = (version: string) =>
      writeChannelStatus(layout, {
        argv: [process.execPath, entry, "wake", "serve"],
        conversation: TECH,
        distSha256: "0".repeat(64),
        pid: 1,
        role: TECH_ROLE,
        schema: 2,
        startedAt: TEST_NOW,
        version,
      });
    install("20.3.3");
    serve("20.3.3");
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    expect(staleChannels(store)).toEqual([]);
    // The package changes under the running server: its accepted wake no longer holds later ones.
    install("20.3.4");
    const stale = await send(TECH_ROLE);
    expect(stale).toMatchObject({ status: "guarded" });
    expect(wakes().at(-1)).toMatchObject({ detail: "channel-server-stale", outcome: "guarded" });
    expect(wakeState(store, TECH_ROLE).outstanding).toBeNull();
    expect(staleChannels(store)).toEqual([
      { at: expect.any(String) as string, role: TECH_ROLE, wake: stale.wake },
    ]);
    expect(await send(TECH_ROLE)).toMatchObject({ status: "guarded" });
    // status reports the role, with or without the apps' Git.
    const reported = collectStatus({ io: { env: {} } }, layout.root, null).staleChannels;
    expect(reported.map(({ role }) => role)).toEqual([TECH_ROLE]);
    // A restarted server records the installed version, and the next send wakes it.
    serve("20.3.4");
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    expect(staleChannels(store)).toEqual([]);
  });

  it("wakes a server that replaces itself during the changeover, then guards it", async () => {
    let now = Date.now();
    const { layout, send, store, wakes } = setup({}, () => new Date(now));
    const entry = join(layout.root, "installed", "dist", "cli.js");
    mkdirSync(join(layout.root, "installed", "dist"), { recursive: true });
    writeFileSync(entry, "// next build\n");
    now = statSync(entry).ctimeMs + 59_000;
    writeChannelStatus(layout, {
      argv: [process.execPath, entry],
      conversation: TECH,
      distSha256: "f".repeat(64),
      pid: 1,
      replaces: true,
      role: TECH_ROLE,
      schema: 2,
      startedAt: TEST_NOW,
      version: "20.3.3",
    });
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    expect(onDisk(wakeFilePath(layout, TECH_ROLE))).toMatchObject({ seq: 1 });
    // A server that has not caught up in a minute is stale, and its wake holds no later one.
    now += 2_000;
    expect(await send(TECH_ROLE)).toMatchObject({ status: "guarded" });
    expect(wakes().at(-1)).toMatchObject({ detail: "channel-server-stale" });
    expect(staleChannels(store)).toHaveLength(1);
  });

  it("guards a server whose dist file changed under the same version", async () => {
    const { layout, send, wakes } = setup();
    const installed = join(layout.root, "installed");
    const entry = join(installed, "dist", "cli.js");
    mkdirSync(join(installed, "dist"), { recursive: true });
    writeFileSync(join(installed, "package.json"), JSON.stringify({ version: "20.3.3" }));
    writeFileSync(entry, "// first build\n");
    writeChannelStatus(layout, {
      argv: [process.execPath, entry],
      conversation: TECH,
      distSha256: "f".repeat(64),
      pid: 1,
      role: TECH_ROLE,
      schema: 2,
      startedAt: TEST_NOW,
      version: "20.3.3",
    });
    expect(await send(TECH_ROLE)).toMatchObject({ status: "guarded" });
    expect(wakes()).toMatchObject([{ detail: "channel-server-stale", outcome: "guarded" }]);
  });
});

describe("Claude wakes", () => {
  it("writes the wake file once per outstanding wake with no payload, and again after a pull", async () => {
    const { layout, send, store, wakes } = setup();
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    const path = wakeFilePath(layout, TECH_ROLE);
    expect(onDisk(path)).toEqual({ count: 1, role: TECH_ROLE, schema: 1, seq: 1 });
    expect(readFileSync(path, "utf8")).not.toContain("Private body");
    expect(await send(TECH_ROLE)).toMatchObject({ status: "coalesced" });
    expect(onDisk(path)).toEqual({ count: 1, role: TECH_ROLE, schema: 1, seq: 1 });
    readInbox(store, { nativeId: TECH, role: TECH_ROLE });
    expect(wakeState(store, TECH_ROLE)).toEqual({ outstanding: null, pending: false });
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    expect(onDisk(path)).toEqual({ count: 1, role: TECH_ROLE, schema: 1, seq: 2 });
    expect(wakes()).toEqual([
      { count: 1, detail: null, harness: "claude", outcome: "accepted", role: TECH_ROLE },
      { count: 1, detail: null, harness: "claude", outcome: "accepted", role: TECH_ROLE },
    ]);
  });

  it("guards a held recipient on the registry flag, logs it and wakes once released", async () => {
    const { layout, send, store, wakes } = setup();
    expect(await send("archies-dog-walks/gameplay")).toMatchObject({
      reason: "recipient-held",
      status: "guarded",
    });
    expect(existsSync(wakeFilePath(layout, "archies-dog-walks/gameplay"))).toBe(false);
    expect(wakeState(store, "archies-dog-walks/gameplay").outstanding).toBeNull();
    expect(wakes()).toEqual([
      {
        count: 1,
        detail: "recipient-held",
        harness: "claude",
        outcome: "guarded",
        role: "archies-dog-walks/gameplay",
      },
    ]);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      delete draft.roles["archies-dog-walks/gameplay"]!.phase;
    });
    expect(await send("archies-dog-walks/gameplay")).toMatchObject({ status: "accepted" });
    expect(onDisk(wakeFilePath(layout, "archies-dog-walks/gameplay"))).toMatchObject({
      count: 2,
      seq: 1,
    });
  });

  it("keeps the role's wake file across a rebind and wakes the new binding", async () => {
    const { layout, send, store, wakes } = setup();
    const path = wakeFilePath(layout, TECH_ROLE);
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    const rotated = "00000000-0000-4000-8000-0000000000e2";
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      draft.roles[TECH_ROLE]!.conversations.claude = rotated;
    });
    // The outstanding wake belongs to the earlier binding, so the next send wakes the new one.
    expect(await send(TECH_ROLE)).toMatchObject({ status: "accepted" });
    expect(onDisk(path)).toEqual({ count: 2, role: TECH_ROLE, schema: 1, seq: 2 });
    expect(await send(TECH_ROLE)).toMatchObject({ status: "coalesced" });
    expect(onDisk(path)).toEqual({ count: 2, role: TECH_ROLE, schema: 1, seq: 2 });
    expect(
      store.index
        .rows("wakes")
        .filter(({ outcome }) => outcome === "accepted")
        .sort((a, b) => Number(a.seq) - Number(b.seq))
        .map(({ conversation }) => conversation),
    ).toEqual([TECH, rotated]);
    expect(wakes()).toHaveLength(2);
  });
});

describe("Codex wakes", () => {
  it("commits a paused send and leaves it unread without connecting to Codex", async () => {
    const { layout } = storeFixture();
    const codex = fakeCodex(ART);
    const connect = vi.fn(async () => codex.client);
    const sender = {
      clock: TEST_CLOCK,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      layout,
      ports: { connect },
    };
    await setWorkspaceWakePaused(layout, true);
    const id = keyedMessageId("game-coordinator", "queued");
    const sent = await storeSend(sender, { body: "Queued work.", key: "queued", to: ART_ROLE });
    expect(sent).toMatchObject({
      duplicate: false,
      message: { id, state: "sent" },
      wake: {
        evidence: { outcome: "guarded", reason: "workspace-wake-paused" },
        status: "guarded",
      },
    });
    expect(connect).not.toHaveBeenCalled();
    expect(codex.calls).toEqual([]);
    const recipient = { clock: TEST_CLOCK, env: { CODEX_THREAD_ID: ART }, layout };
    expect(await storePeek(recipient)).toMatchObject({
      count: 1,
      messages: [{ id, state: "sent" }],
    });
    expect((await storePeekMessage(recipient, id)).wake).toMatchObject(sent.wake.evidence);
  });

  it("waits for an in-flight Codex queue add before completing a workspace pause", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const codex = fakeCodex(ART, async (params) => {
      entered.resolve();
      await release.promise;
      return {
        queuedSubmission: {
          clientUserMessageId: params.clientUserMessageId,
          id: `queue-${String(params.clientUserMessageId)}`,
          input: params.input,
        },
      };
    });
    const { layout, send, store } = setup({ connect: async () => codex.client });
    const sending = send(ART_ROLE);
    try {
      await entered.promise;
      const pausing = setWorkspaceWakePaused(layout, true);
      // The in-flight add holds a shared lease, and the exclusive pause has not taken the lock.
      const lock = join(layout.varDir, "workspace-wakes.lock");
      expect(lockIsFree(lock)).toBe(false);
      holdLock(lock, { nonBlocking: true, shared: true }).release();
      expect(workspaceWakePaused(layout)).toBe(false);
      release.resolve();
      await pausing;
      expect(await sending).toMatchObject({ status: "accepted" });
      expect(workspaceWakePaused(layout)).toBe(true);
      expect(codex.adds()).toHaveLength(1);
    } finally {
      release.resolve();
      await sending;
      store.close();
    }
  });

  it("queues one wake with no payload and needs no decision marker", async () => {
    const codex = fakeCodex(ART);
    const { layout, send, store } = setup({ connect: () => Promise.resolve(codex.client) });
    const accepted = await send(ART_ROLE);
    expect(accepted).toMatchObject({ status: "accepted" });
    const claim = store.event(`wake.claimed:${accepted.wake}`);
    expect(claim?.payload).toMatchObject({
      count: 1,
      messages: [uuid(1)],
      textFormat: "action-v4",
    });
    const completion = store.event(`wake.completed:${accepted.wake}`);
    const receiptPath = join(storeRoot(layout), "wake", "codex", `${accepted.wake}.json`);
    expect(codexWakeProof(completion)).toEqual({
      queueId: `queue-${accepted.wake}`,
      receiptSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      recipient: ART,
      status: "accepted",
      textSha256: sha256Hex(CURRENT_NOTICE),
    });
    // The stored completion makes the receipt and its lock redundant.
    expect(existsSync(receiptPath)).toBe(false);
    expect(existsSync(`${receiptPath}.lock`)).toBe(false);
    expect(JSON.stringify(completion)).not.toContain(SECRET_BODY.trim());
    expect(codexWakeProof({ ...completion!, key: `wake.completed:${uuid(99)}` })).toBeUndefined();
    expect(
      codexWakeProof({ ...completion!, payload: { ...completion!.payload, outcome: "failed" } }),
    ).toBeUndefined();
    expect(await send(ART_ROLE)).toMatchObject({ status: "coalesced" });
    expect(codex.adds()).toHaveLength(1);
    expect(codex.adds()[0]?.input).toEqual([
      {
        text: CURRENT_NOTICE,
        text_elements: [],
        type: "text",
      },
    ]);
    expect(JSON.stringify(codex.calls)).not.toContain("Private body");
    expect(codex.calls.map(({ method }) => method)).not.toContain("thread/items/list");
    expect(wakeState(store, ART_ROLE).outstanding).not.toBeNull();
  });

  it("replays the exact durable Codex proof", async () => {
    const format = "action-v4";
    const expected = CURRENT_NOTICE;
    const { layout, store } = setup();
    const id = uuid(50);
    const actor = { nativeId: null, role: null };
    store.append({
      actor,
      key: `wake.claimed:${id}`,
      kind: "wake.claimed",
      payload: {
        conversation: ART,
        count: 1,
        harness: "codex",
        role: ART_ROLE,
        textFormat: format,
        wake: id,
      },
    });
    const receiptSha256 = "a".repeat(64);
    store.append({
      actor,
      key: `wake.completed:${id}`,
      kind: "wake.completed",
      payload: {
        codexReceipt: {
          queueId: "stored-queue",
          receiptSha256,
          recipient: ART,
          status: "accepted",
          textSha256: sha256Hex(expected),
        },
        outcome: "accepted",
        role: ART_ROLE,
        wake: id,
      },
    });
    store.close();
    const restored = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const text = claimedCodexWakeText(restored.event(`wake.claimed:${id}`));
      expect(text).toBe(expected);
      const claim = restored.event(`wake.claimed:${id}`)!;
      expect(() => claimedCodexWakeText({ ...claim, key: "wake.claimed:other" })).toThrow(
        "wake-claim-unavailable",
      );
      const recounted = { ...claim, payload: { ...claim.payload, count: 17 } };
      expect(claimedCodexWakeText(recounted)).toBe(expected);
      expect(() =>
        claimedCodexWakeText({ ...claim, payload: { ...claim.payload, textFormat: "unknown" } }),
      ).toThrow("wake-claim-unavailable");
      const codex = fakeCodex(ART);
      const transport = codexQueueTransport({
        connect: () => Promise.resolve(codex.client),
        readTerminalProof: (requestId) =>
          codexWakeProof(restored.event(`wake.completed:${requestId}`)),
      });
      const path = join(storeRoot(layout), "wake", "codex", `${id}.json`);
      const request = { recipient: ART, requestId: id };
      expect(await transport.send(path, { ...request, text })).toMatchObject({
        queueId: "stored-queue",
        receiptSha256,
        status: "accepted",
      });
      expect(
        await transport.send(path, {
          ...request,
          text: `${expected} extra`,
        }),
      ).toMatchObject({
        status: "ambiguous",
      });
      const later = uuid(51);
      sendMessage(restored, SENDER, {
        id: later,
        body: SECRET_BODY,
        to: ART_ROLE,
      });
      expect(
        await wakeRecipient(
          {
            env: {},
            layout,
            store: restored,
            ports: { connect: () => Promise.resolve(codex.client) },
          },
          ART_ROLE,
        ),
      ).toEqual({ status: "coalesced", wake: id });
      expect(messageWake(restored, later, ART_ROLE, "sent")).toMatchObject({
        outcome: "coalesced",
        wake: id,
      });
      expect(codex.calls).toEqual([]);
      expect(existsSync(path)).toBe(false);
    } finally {
      restored.close();
    }
  });

  it.each([
    ["incomplete", () => ({ data: [], truncated: true })],
    ["pagination-unverified", () => ({ data: [], nextCursor: "same-page" })],
    [
      "timeout",
      () => {
        throw new NativeTimeout(SECRET_BODY);
      },
    ],
    [
      "refused",
      () => {
        throw new RpcError({ code: -32601, message: SECRET_BODY }, "thread/queue/list");
      },
    ],
    [
      "unverified",
      () => {
        throw new Error(SECRET_BODY);
      },
    ],
  ] as const)("keeps a wake guarded when queue inventory is %s", async (reason, page) => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    codex.client.call = async (method, params) =>
      method === "thread/queue/list" ? page() : call(method, params);
    const { send, store } = setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_ROLE)).toMatchObject({ status: "guarded" });
    const evidence = messageWake(store, uuid(1), ART_ROLE, "sent");
    expect(evidence).toMatchObject({
      nextAction: "collect-at-safe-boundary",
      outcome: "guarded",
      reason: `native-notice-queue-${reason}`,
    });
    expect(JSON.stringify(evidence)).not.toContain(SECRET_BODY.trim());
    expect(codex.adds()).toHaveLength(0);
    expect(store.index.rows("messages").map(({ state }) => state)).toEqual(["sent"]);
  });

  it("recognizes a queued wake that arrives after the first clear queue read", async () => {
    const text = CURRENT_NOTICE;
    const codex = fakeCodex(ART);
    const entry = {
      clientUserMessageId: "earlier",
      id: "queue-earlier",
      input: [
        {
          text,
          type: "text",
        },
      ],
    };
    const call = codex.client.call.bind(codex.client);
    let reads = 0;
    codex.client.call = (method, params) =>
      method === "thread/queue/list"
        ? Promise.resolve({ data: reads++ === 0 ? [] : [entry] })
        : call(method, params);
    const { send, store } = setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_ROLE)).toMatchObject({ status: "guarded" });
    expect(messageWake(store, uuid(1), ART_ROLE, "sent")).toMatchObject({
      nextAction: "collect-at-safe-boundary",
      outcome: "guarded",
      reason: "native-notice-already-queued",
    });
    expect(codex.adds()).toHaveLength(0);
  });

  it("does not coalesce edited notices", async () => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    const texts = [`${CURRENT_NOTICE} extra`, CURRENT_NOTICE.replace("inbox", "inbox --peek")];
    codex.client.call = async (method, params) =>
      method === "thread/queue/list"
        ? {
            data: texts.map((text, index) => ({
              clientUserMessageId: `other-${index}`,
              id: `queue-${index}`,
              input: [{ text, type: "text" }],
            })),
          }
        : call(method, params);
    const { send } = setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_ROLE)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
  });

  it("logs a native refusal as failed and leaves nothing outstanding for the next send", async () => {
    const codex = fakeCodex(ART, () => {
      throw new RpcError({ code: -32600, message: "refused" }, "thread/queue/add");
    });
    const { send, store } = setup({ connect: () => Promise.resolve(codex.client) });
    const classified = await send(ART_ROLE);
    expect(classified).toMatchObject({ status: "failed" });
    expect(codexWakeProof(store.event(`wake.completed:${classified.wake}`))).toMatchObject({
      recipient: ART,
      status: "rejected",
    });
    expect(wakeState(store, ART_ROLE)).toEqual({ outstanding: null, pending: true });
    expect(await send(ART_ROLE)).toMatchObject({ status: "failed" });
    expect(codex.adds()).toHaveLength(2);
  });

  it("keeps an ambiguous native send outside terminal proof", async () => {
    const codex = fakeCodex(ART, () => {
      throw new NativeTimeout("unknown outcome");
    });
    const { layout, send, store } = setup({ connect: () => Promise.resolve(codex.client) });
    const { status, wake } = await send(ART_ROLE);
    expect(status).toBe("ambiguous");
    const completion = store.event(`wake.completed:${wake}`);
    expect(completion?.payload).not.toHaveProperty("codexReceipt");
    expect(codexWakeProof(completion)).toBeUndefined();
    // An unknown outcome keeps its receipt for reconciliation.
    const receiptPath = join(storeRoot(layout), "wake", "codex", `${wake}.json`);
    expect(existsSync(receiptPath)).toBe(true);
    expect(existsSync(`${receiptPath}.lock`)).toBe(true);
  });

  it("logs an error raised before the queue request as failed with its cause, and retries", async () => {
    const codex = fakeCodex(ART);
    const { send, store, wakes } = setup({ connect: () => Promise.resolve(codex.client) });
    const event = store.event.bind(store);
    const lookup = vi
      .spyOn(store, "event")
      .mockImplementation((key) => (key.startsWith("wake.claimed:") ? undefined : event(key)));
    expect(await send(ART_ROLE)).toMatchObject({
      reason: "wake-claim-unavailable",
      status: "failed",
    });
    lookup.mockRestore();
    expect(codex.adds()).toHaveLength(0);
    expect(wakeState(store, ART_ROLE).outstanding).toBeNull();
    expect(store.index.get("wake_failures", [ART_ROLE])).toMatchObject({ count: 1 });
    expect(await send(ART_ROLE)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
    expect(wakes().map(({ detail, outcome }) => ({ detail, outcome }))).toEqual([
      { detail: "wake-claim-unavailable", outcome: "failed" },
      { detail: null, outcome: "accepted" },
    ]);
  });

  it("guards without connecting while the recipient has a pending store question", async () => {
    let connections = 0;
    const codex = fakeCodex(ART);
    const { send, store } = setup({
      connect: () => {
        connections++;
        return Promise.resolve(codex.client);
      },
    });
    openQuestion(store, { nativeId: ART, role: ART_ROLE }, { id: "q-art-1", title: "Proceed?" });
    expect(await send(ART_ROLE)).toMatchObject({
      reason: "recipient-question-pending",
      status: "guarded",
    });
    expect(connections).toBe(0);
  });

  it("rechecks a role hold set while a Codex wake is connecting", async () => {
    const codex = fakeCodex(ART);
    const { layout, send, store } = setup({
      connect: () => {
        const writer = Store.forLayout(TEST_CONTEXT, layout);
        setHold(
          writer,
          { nativeId: ART, role: ART_ROLE },
          {
            id: "art-held",
            reason: "User paused.",
            scope: "role",
          },
        );
        writer.close();
        return Promise.resolve(codex.client);
      },
    });
    expect(await send(ART_ROLE)).toMatchObject({ status: "guarded" });
    expect(codex.adds()).toEqual([]);
    expect(wakeState(store, ART_ROLE)).toEqual({ outstanding: null, pending: true });
    expect(await send(ART_ROLE)).toMatchObject({
      reason: "recipient-hold-active",
      status: "guarded",
    });
  });

  it("guards while the thread waits on a native question or approval", async () => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    codex.client.call = (method, params) =>
      method === "thread/read"
        ? Promise.resolve({
            thread: {
              canAcceptDirectInput: true,
              id: ART,
              parentThreadId: null,
              source: "cli",
              status: { activeFlags: ["waitingOnUserInput"], type: "active" },
            },
          })
        : call(method, params);
    const { send, store } = setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_ROLE)).toMatchObject({ status: "guarded" });
    expect(codex.adds()).toEqual([]);
    expect(store.index.rows("wakes")[0]?.detail).toBe("state-unavailable");
  });
});

describe("abandoned claims", () => {
  it("coalesces behind a recent claim and wakes again once the claim is abandoned", async () => {
    const { layout } = storeFixture();
    let now = Date.parse(TEST_NOW);
    const store = Store.forLayout({ clock: () => new Date(now), env: {} }, layout);
    try {
      const context = { env: {}, layout, store };
      const stuck = uuid(70);
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(71), to: TECH_ROLE });
      // The claiming process stopped before recording a completion.
      store.append({
        actor: { nativeId: null, role: null },
        key: `wake.claimed:${stuck}`,
        kind: "wake.claimed",
        payload: {
          conversation: TECH,
          count: 1,
          harness: "claude",
          messages: [uuid(71)],
          role: TECH_ROLE,
          wake: stuck,
        },
      });
      now += ABANDONED_CLAIM_MS - 1000;
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(72), to: TECH_ROLE });
      expect(await wakeRecipient(context, TECH_ROLE)).toEqual({ status: "coalesced", wake: stuck });
      now += 2000;
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(73), to: TECH_ROLE });
      const woken = await wakeRecipient(context, TECH_ROLE);
      expect(woken).toMatchObject({ status: "accepted" });
      expect(woken.wake).not.toBe(stuck);
      expect(store.event(`wake.completed:${stuck}`)?.payload).toMatchObject({
        detail: "wake-claim-abandoned",
        outcome: "failed",
      });
      expect(store.index.get("wake_failures", [TECH_ROLE])).toMatchObject({ count: 1 });
      expect(onDisk(wakeFilePath(layout, TECH_ROLE))).toMatchObject({ count: 3 });
    } finally {
      store.close();
    }
  });
});

describe("keyed send retries", () => {
  it("wakes on a retry when the first send stored the original but its wake threw", async () => {
    const { layout } = storeFixture();
    let fail = true;
    const storeGuard = vi.fn(() => {
      if (fail) {
        throw new Error("guard unavailable");
      }
      return { status: "clear" as const };
    });
    const sender = {
      clock: TEST_CLOCK,
      env: { CLAUDE_CODE_SESSION_ID: COORDINATOR },
      layout,
      ports: { storeGuard },
    };
    const request = { body: "Retry me.", key: "retry", to: TECH_ROLE };
    const id = keyedMessageId("game-coordinator", "retry");
    await expect(storeSend(sender, request)).rejects.toThrow("guard unavailable");
    expect(existsSync(wakeFilePath(layout, TECH_ROLE))).toBe(false);
    fail = false;
    expect(await storeSend(sender, request)).toMatchObject({
      duplicate: true,
      message: { id, state: "sent" },
      wake: { evidence: { outcome: "accepted" }, status: "accepted" },
    });
    expect(existsSync(wakeFilePath(layout, TECH_ROLE))).toBe(true);
    // The claimed wake covers the original for the current binding, so a further retry wakes none.
    expect(await storeSend(sender, request)).toMatchObject({
      duplicate: true,
      wake: { status: "coalesced" },
    });
    const store = Store.forLayout(TEST_CONTEXT, layout);
    try {
      expect(store.index.rows("wakes").map(({ outcome, role }) => ({ outcome, role }))).toEqual([
        { outcome: "accepted", role: TECH_ROLE },
      ]);
    } finally {
      store.close();
    }
  });
});
