import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { runningClient, writeTranscript } from "../../adapters/claude/testFixture.ts";
import { NativeTimeout, RpcError } from "../../adapters/codex/rpc.ts";
import { recordAct } from "../../adapters/shared/kitAct.ts";
import { wakeFilePath, wakeText } from "../../adapters/shared/wakeFile.ts";
import type { Clock } from "../../core/clock.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../../core/configuration/workspaceWake.ts";
import { holdLock, LockBusy } from "../../core/files/lock.ts";
import { keyedMessageId, sha256Hex } from "../../core/ids.ts";
import { TEST_CLOCK, TEST_CONTEXT, TEST_NOW } from "../../core/testFixtures.ts";
import { moveSession } from "../../registry/sessions.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { Store } from "../db.ts";
import * as questions from "../decisions/questions.ts";
import { cancelQuestion, openQuestion } from "../decisions/questions.ts";
import { type RunState, sessionStates } from "../sessions/running.ts";
import { ART, COORDINATOR, fakeCodex, storeFixture, TECH, withStore } from "../testStore.ts";
import { StoreError } from "../types.ts";
import { sendMessage, takeMessages } from "./messages.ts";
import { storeMessageList, storePeekMessage, storeSend, storeWakeWaiting } from "./service.ts";
import { takeAll } from "./testMessages.ts";
import {
  missedWake,
  outstandingWake,
  WAKE_HOLD_MS,
  type WakePorts,
  wakeRecipient,
} from "./wake.ts";
import { messageWake } from "./wakeEvidence.ts";

const SENDER = {
  conversation: "00000000-0000-4000-8000-0000000000c1",
  address: "game-coordinator",
};
const TECH_ADDRESS = "archies-dog-walks/tech";
const ART_ADDRESS = "archies-dog-walks/art";
const TECH_SESSION = "archie-tech";
const ART_SESSION = "archie-art";
const ENTRY = "/opt/ck/cli.js";
/** A notice an earlier claim recorded, under another CLI path and root. */
const CLAIMED_COMMAND = "node /old/cli.js --root /old/ws msg list";
const CURRENT_NOTICE = wakeText(CLAIMED_COMMAND, ["game-coordinator"]);
const SECRET_BODY = "Private body that must never reach a native transport.\n";

it("wakes a Codex session in the shared Codex directory", async () => {
  const address = "game-kit";
  const { layout, root } = storeFixture((sessions) => {
    sessions.find(({ address }) => address === ART_ADDRESS)!.address = address;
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
    sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(1), to: address });
    expect(
      await wakeRecipient(
        { env: {}, layout, ports: { connect: async () => client }, store },
        address,
      ),
    ).toMatchObject({ status: "accepted" });
    expect(fake.adds()).toHaveLength(1);
    expect(fake.calls.some(({ method }) => method === "thread/list")).toBe(false);
  } finally {
    store.close();
  }
});

/** The wake file's parsed contents. */
/** The time from which the `seq` of a wake file counts. */
const START = TEST_CLOCK().getTime();

function onDisk(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

/** The store fixture, with a connected Claude session of the tech role. */
async function setup(ports: WakePorts = {}, clock: Clock = TEST_CLOCK) {
  const fixture = storeFixture();
  await runningClient(fixture.layout, TECH_SESSION);
  const store = Store.forLayout({ ...TEST_CONTEXT, clock }, fixture.layout);
  let n = 0;
  const send = async (to: string) => {
    n++;
    sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(n), to });
    return wakeRecipient({ entry: ENTRY, env: {}, layout: fixture.layout, ports, store }, to);
  };
  const wakes = () =>
    [...store.index.rows("wakes")]
      .sort((a, b) => Number(a.seq) - Number(b.seq))
      .map(({ address, count, detail, harness, outcome }) => ({
        count,
        detail,
        harness,
        outcome,
        address,
      }));
  return { ...fixture, send, store, wakes };
}

describe("wakes behind an accepted wake", () => {
  const OTHER = { conversation: ART, address: ART_ADDRESS };

  it("coalesces a covered sender and wakes again for a new one", async () => {
    const { layout, send, store, wakes } = await setup();
    const context = { env: {}, layout, store };
    const path = wakeFilePath(layout, TECH_SESSION);
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    const first = outstandingWake(store, TECH_ADDRESS, {
      conversation: TECH,
      session: TECH_SESSION,
    })!.id;
    expect(await send(TECH_ADDRESS)).toEqual({ status: "coalesced", wake: first });
    // Another sender's message gets its own wake while the first is still outstanding.
    sendMessage(store, OTHER, { body: SECRET_BODY, id: uuid(90), to: TECH_ADDRESS });
    const second = await wakeRecipient(context, TECH_ADDRESS);
    expect(second).toMatchObject({ status: "accepted" });
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: TECH, session: TECH_SESSION })?.id,
    ).toBe(second.wake);
    expect(onDisk(path)).toMatchObject({ count: 3, seq: START + 2 });
    expect(messageWake(store, uuid(90))).toMatchObject({
      outcome: "accepted",
      reason: null,
      wake: second.wake,
    });
    // Both senders are now covered, so either coalesces.
    sendMessage(store, OTHER, { body: SECRET_BODY, id: uuid(91), to: TECH_ADDRESS });
    expect(await wakeRecipient(context, TECH_ADDRESS)).toEqual({
      status: "coalesced",
      wake: second.wake,
    });
    expect(messageWake(store, uuid(91))).toMatchObject({
      outcome: "coalesced",
      reason: "prior-wake-outstanding",
    });
    expect(await send(TECH_ADDRESS)).toEqual({ status: "coalesced", wake: second.wake });
    takeAll(store, { conversation: TECH, address: TECH_ADDRESS }, "archie-tech");
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(wakes().map(({ outcome }) => outcome)).toEqual(["accepted", "accepted", "accepted"]);
  });

  it.each([
    ["unreachable", null],
    ["incompatible", '{"protocols":[99],"service":"coordination-kit","version":"99.0.0"}\n'],
  ])(
    "refuses a wake while the service is %s, and leaves it for its return",
    async (state, hello) => {
      const { layout, send, wakes } = await setup();
      const path = join(layout.root, "s.sock");
      if (hello !== null) {
        const service = createServer((socket) => {
          socket.on("error", () => undefined);
          socket.end(hello);
        });
        await new Promise<void>((done) => {
          service.listen(path, done);
        });
        onTestFinished(() => void service.close());
      }
      vi.stubEnv("COORDINATION_KIT_SERVICE_SOCKET", path);
      onTestFinished(() => void vi.unstubAllEnvs());
      const refused = await send(TECH_ADDRESS);
      expect([refused.status, missedWake(refused)]).toEqual(["refused", null]);
      expect(wakes()).toMatchObject([{ detail: `wake-service-${state}`, outcome: "refused" }]);
      expect(onDisk(wakeFilePath(layout, TECH_SESSION))).toMatchObject({ seq: START + 1 });
      vi.unstubAllEnvs();
      expect(await send(TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    },
  );
});

describe("wake targets", () => {
  const TECH_2 = "archie-tech-pi";
  const SECOND = uuid(200);
  const asker = { conversation: SECOND, address: TECH_ADDRESS, session: TECH_2 };

  /** A Claude and a Pi session of the tech role; those of `running` are connected. */
  async function address(...running: string[]) {
    const fixture = storeFixture((sessions) => {
      sessions.push({ conversation: SECOND, address: TECH_ADDRESS, harness: "pi" });
    });
    for (const session of running) {
      // eslint-disable-next-line no-await-in-loop
      await runningClient(fixture.layout, session);
    }
    // Claude has the lead's conversation, so without a connection to the wake service it is assumed to run.
    const config = join(fixture.base, "claude");
    writeTranscript(join(config, "projects", "p"), TECH);
    const store = Store.forLayout(TEST_CONTEXT, fixture.layout);
    onTestFinished(() => store.close());
    const context = { env: { CLAUDE_CONFIG_DIR: config }, layout: fixture.layout, store };
    const seq = (session: string) => {
      const path = wakeFilePath(fixture.layout, session);
      return existsSync(path) ? (onDisk(path) as { seq: number }).seq - START : 0;
    };
    return { context, seq, store };
  }

  it("withholds only the wakes of the session whose question is pending", async () => {
    const { context, seq, store } = await address(TECH_SESSION, TECH_2);
    openQuestion(store, asker, { id: "q-b", title: "Proceed?" });
    sendMessage(store, SENDER, { body: "Role.", id: uuid(1), to: TECH_ADDRESS });
    expect(await wakeRecipient(context, TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(seq(TECH_SESSION)).toBe(1);
    takeAll(store, { conversation: TECH, address: TECH_ADDRESS }, TECH_SESSION);
    sendMessage(store, SENDER, { body: "You.", id: uuid(2), session: TECH_2, to: TECH_ADDRESS });
    expect(await wakeRecipient(context, TECH_ADDRESS, TECH_2)).toMatchObject({
      reason: "recipient-question-pending",
      status: "refused",
    });
    cancelQuestion(store, asker, "q-b", "Settled");
    // The answer wakes the asker, which then takes its own message.
    expect(await wakeRecipient(context, TECH_ADDRESS)).toMatchObject({
      status: "accepted",
    });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 1]);
    const both = {
      running: new Map([
        [TECH_SESSION, true],
        [TECH_2, true],
      ]),
    };
    const members = { ...both, sessions: () => [TECH_SESSION, TECH_2] };
    expect(takeMessages(store, asker, members).messages.map(({ id }) => id)).toEqual([uuid(2)]);
  });

  it("keeps each session's wake apart: one neither replaces nor covers another's", async () => {
    const { context, seq, store } = await address(TECH_SESSION, TECH_2);
    sendMessage(store, SENDER, { body: "Role.", id: uuid(1), to: TECH_ADDRESS });
    const lead = await wakeRecipient(context, TECH_ADDRESS);
    expect(lead).toMatchObject({ status: "accepted" });
    // The same sender's message to the other session wakes that session.
    sendMessage(store, SENDER, { body: "You.", id: uuid(2), session: TECH_2, to: TECH_ADDRESS });
    const other = await wakeRecipient(context, TECH_ADDRESS, TECH_2);
    expect(other).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 1]);
    // Each wake counts only the messages offered to its session: the role's message is the lead's.
    const count = (session: string) =>
      (onDisk(wakeFilePath(context.layout, session)) as { count: number }).count;
    expect([count(TECH_SESSION), count(TECH_2)]).toEqual([1, 1]);
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: TECH, session: TECH_SESSION })?.id,
    ).toBe(lead.wake);
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: SECOND, session: TECH_2 })?.id,
    ).toBe(other.wake);
    // The lead's read settles its own wake only.
    takeAll(store, { conversation: TECH, address: TECH_ADDRESS }, TECH_SESSION);
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: SECOND, session: TECH_2 })?.id,
    ).toBe(other.wake);
    sendMessage(store, SENDER, { body: "Again.", id: uuid(3), session: TECH_2, to: TECH_ADDRESS });
    expect(await wakeRecipient(context, TECH_ADDRESS, TECH_2)).toEqual({
      status: "coalesced",
      wake: other.wake,
    });
  });

  it("wakes each session with messages offered to it in one call", async () => {
    const { context, seq, store } = await address(TECH_SESSION, TECH_2);
    sendMessage(store, SENDER, { body: "Role.", id: uuid(1), to: TECH_ADDRESS });
    sendMessage(store, SENDER, { body: "You.", id: uuid(2), session: TECH_2, to: TECH_ADDRESS });
    // One call wakes the lead for the role's message and the other session for its own, and
    // reports the first accepted wake.
    const woken = await wakeRecipient(context, TECH_ADDRESS);
    expect(woken).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 1]);
    expect(store.index.get("wakes", [woken.wake!])?.session).toBe(TECH_SESSION);
    expect(await wakeRecipient(context, TECH_ADDRESS)).toMatchObject({ status: "coalesced" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 1]);
  });

  it("wakes the session a message passes to when the session that took it has stopped", async () => {
    const { context, seq, store } = await address(TECH_SESSION);
    sendMessage(store, SENDER, { body: "Role.", id: uuid(1), to: TECH_ADDRESS });
    // The second session took it while the lead looked stopped, then stopped itself.
    const states = {
      running: new Map<string, RunState>([
        [TECH_SESSION, false],
        [TECH_2, true],
      ]),
      sessions: () => [TECH_SESSION, TECH_2],
    };
    expect(takeMessages(store, asker, states).messages.map(({ id }) => id)).toEqual([uuid(1)]);
    expect(await wakeRecipient(context, TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 0]);
  });

  it("offers to and wakes a session known to run before a lead assumed to run", async () => {
    const { context, seq, store } = await address(TECH_2);
    // A question without a session withholds no session's wakes and leaves the choice alone.
    openQuestion(
      store,
      { conversation: SECOND, address: TECH_ADDRESS },
      { id: "q-c", title: "Role?" },
    );
    sendMessage(store, SENDER, { body: "Role.", id: uuid(1), to: TECH_ADDRESS });
    expect(await wakeRecipient(context, TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([0, 1]);
    const states = await sessionStates(context, readRegistry(context.layout).sessions);
    expect(states.get(TECH_SESSION)).toBe("assumed");
    const members = { running: states, sessions: () => [TECH_SESSION, TECH_2] };
    expect(takeMessages(store, asker, members, true).messages.map(({ id }) => id)).toEqual([
      uuid(1),
    ]);
  });

  it("refuses a wake to a Claude session without a connection to the wake service", async () => {
    const { context, seq, store } = await address();
    sendMessage(store, SENDER, { body: "Role.", id: uuid(1), to: TECH_ADDRESS });
    expect(await wakeRecipient(context, TECH_ADDRESS)).toMatchObject({
      reason: "manual-list-required",
      status: "refused",
    });
    expect(seq(TECH_SESSION)).toBe(0);
  });
});

describe("Claude wakes", () => {
  it("writes the wake file once per outstanding wake with no payload, and again after a pull", async () => {
    const { layout, send, store, wakes } = await setup();
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    const path = wakeFilePath(layout, TECH_SESSION);
    expect(onDisk(path)).toEqual({ count: 1, schema: 2, seq: START + 1, session: TECH_SESSION });
    expect(readFileSync(path, "utf8")).not.toContain("Private body");
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "coalesced" });
    expect(onDisk(path)).toEqual({ count: 1, schema: 2, seq: START + 1, session: TECH_SESSION });
    takeAll(store, { conversation: TECH, address: TECH_ADDRESS }, "archie-tech");
    expect(
      outstandingWake(store, TECH_ADDRESS, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(onDisk(path)).toEqual({ count: 1, schema: 2, seq: START + 2, session: TECH_SESSION });
    expect(wakes()).toEqual([
      { count: 1, detail: null, harness: "claude", outcome: "accepted", address: TECH_ADDRESS },
      { count: 1, detail: null, harness: "claude", outcome: "accepted", address: TECH_ADDRESS },
    ]);
  });

  it("wakes a Claude session again once a /clear has moved it to a new conversation", async () => {
    const { layout, send, store } = await setup();
    const path = wakeFilePath(layout, TECH_SESSION);
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "coalesced" });
    const cleared = uuid(202);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      moveSession(draft, TECH_SESSION, cleared, { field: "clearedFrom", from: [TECH] });
    });
    // The wake went to the earlier conversation, so the same sender's next message wakes again.
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(onDisk(path)).toEqual({ count: 3, schema: 2, seq: START + 2, session: TECH_SESSION });
    expect(await send(TECH_ADDRESS)).toMatchObject({ status: "coalesced" });
    expect(
      [...store.index.rows("wakes")]
        .sort((a, b) => Number(a.seq) - Number(b.seq))
        .map(({ conversation }) => conversation),
    ).toEqual([TECH, cleared]);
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
    const sent = await storeSend(sender, { body: "Queued work.", key: "queued", to: ART_ADDRESS });
    expect(sent).toMatchObject({
      duplicate: false,
      message: { id, state: "sent" },
      wake: {
        evidence: { outcome: "refused", reason: "workspace-wake-paused" },
        status: "refused",
      },
    });
    expect(connect).not.toHaveBeenCalled();
    expect(codex.calls).toEqual([]);
    const recipient = { clock: TEST_CLOCK, env: { CODEX_THREAD_ID: ART }, layout };
    expect(await storeMessageList(recipient, { peek: true })).toMatchObject({
      messages: [{ id, state: "sent" }],
    });
    expect((await storePeekMessage(recipient, id)).wake).toMatchObject(sent.wake.evidence);
  });

  it("wakes a session once for the messages to it or its role that waited while it was stopped", async () => {
    const { layout } = storeFixture();
    const codex = fakeCodex(ART);
    const ports = { connect: async () => codex.client };
    const sender = { clock: TEST_CLOCK, env: { HOME: layout.root }, layout, ports };
    const launchDir = join(layout.varDir, "launch");
    for (const target of [{ to: ART_ADDRESS }, { session: ART_SESSION }]) {
      recordAct(launchDir, { conversation: ART, harness: "codex" }, "stopped");
      const { length } = codex.adds();
      // eslint-disable-next-line no-await-in-loop
      const sent = await storeSend(sender, { body: "Waiting.", ...target });
      expect(sent.wake).toMatchObject({
        evidence: { reason: "session-not-running" },
        status: "refused",
      });
      recordAct(launchDir, { conversation: ART, harness: "codex" }, "started");
      // eslint-disable-next-line no-await-in-loop
      await storeWakeWaiting(sender, { address: ART_ADDRESS, session: ART_SESSION });
      // eslint-disable-next-line no-await-in-loop
      await storeWakeWaiting(sender, { address: ART_ADDRESS, session: ART_SESSION });
      expect(codex.adds()).toHaveLength(length + 1);
      // A restart can have ended the turn of that wake.
      // eslint-disable-next-line no-await-in-loop
      await storeWakeWaiting(sender, { address: ART_ADDRESS, again: true, session: ART_SESSION });
      expect(codex.adds()).toHaveLength(length + 2);
      // eslint-disable-next-line no-await-in-loop
      await storeMessageList({ clock: TEST_CLOCK, env: { CODEX_THREAD_ID: ART }, layout });
    }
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
    const { layout, send, store } = await setup({ connect: async () => codex.client });
    const sending = send(ART_ADDRESS);
    try {
      await entered.promise;
      const pausing = setWorkspaceWakePaused(layout, true);
      // The in-flight add holds a shared lease, and the exclusive pause has not taken the lock.
      const lock = join(layout.varDir, "workspace-wakes.lock");
      expect(() => holdLock(lock, { nonBlocking: true })).toThrow(LockBusy);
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
    const { layout, send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    const accepted = await send(ART_ADDRESS);
    expect(accepted).toMatchObject({ status: "accepted" });
    const claim = store.event(`wake.claimed:${accepted.wake}`);
    const listCommand = `node ${ENTRY} --workspace ${layout.root} msg list`;
    const notice = wakeText(listCommand, ["game-coordinator"]);
    expect(claim?.payload).toMatchObject({
      count: 1,
      listCommand,
      messages: [uuid(1)],
      senders: ["game-coordinator"],
      textFormat: "action-v6",
    });
    const completion = store.event(`wake.completed:${accepted.wake}`);
    expect(completion?.payload).toEqual({
      blocker: null,
      address: ART_ADDRESS,
      detail: null,
      outcome: "accepted",
      wake: accepted.wake,
    });
    expect(existsSync(join(layout.varDir, "wake", "codex"))).toBe(false);
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "coalesced" });
    expect(codex.adds()).toHaveLength(1);
    expect(codex.adds()[0]?.input).toEqual([
      {
        text: notice,
        text_elements: [],
        type: "text",
      },
    ]);
    expect(JSON.stringify(codex.calls)).not.toContain("Private body");
    expect(codex.calls.map(({ method }) => method)).not.toContain("thread/items/list");
    expect(
      outstandingWake(store, ART_ADDRESS, { conversation: ART, session: ART_SESSION }),
    ).not.toBeNull();
  });

  it("replays a completion with the Codex receipt of an earlier release", async () => {
    const format = "action-v6";
    const expected = CURRENT_NOTICE;
    const { layout, store } = await setup();
    const id = uuid(50);
    const actor = { conversation: null, address: null };
    store.append({
      actor,
      key: `wake.claimed:${id}`,
      kind: "wake.claimed",
      payload: {
        conversation: ART,
        count: 1,
        harness: "codex",
        address: ART_ADDRESS,
        listCommand: CLAIMED_COMMAND,
        senders: ["game-coordinator"],
        session: ART_SESSION,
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
        address: ART_ADDRESS,
        wake: id,
      },
    });
    store.close();
    const restored = Store.forLayout(TEST_CONTEXT, layout);
    try {
      const codex = fakeCodex(ART);
      const later = uuid(51);
      sendMessage(restored, SENDER, {
        id: later,
        body: SECRET_BODY,
        to: ART_ADDRESS,
      });
      expect(
        await wakeRecipient(
          {
            env: {},
            layout,
            store: restored,
            ports: { connect: () => Promise.resolve(codex.client) },
          },
          ART_ADDRESS,
        ),
      ).toEqual({ status: "coalesced", wake: id });
      expect(messageWake(restored, later)).toMatchObject({
        outcome: "coalesced",
        wake: id,
      });
      // Only the running check reaches Codex.
      expect(codex.calls.map(({ method }) => method)).toEqual(["thread/loaded/list"]);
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
        throw new RpcError({ code: -32601, message: SECRET_BODY });
      },
    ],
    [
      "unverified",
      () => {
        throw new Error(SECRET_BODY);
      },
    ],
  ] as const)("keeps a wake refused when queue inventory is %s", async (reason, page) => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    codex.client.call = async (method, params) =>
      method === "thread/queue/list" ? page() : call(method, params);
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "refused" });
    const evidence = messageWake(store, uuid(1));
    expect(evidence).toMatchObject({
      outcome: "refused",
      reason: `native-notice-queue-${reason}`,
    });
    expect(JSON.stringify(evidence)).not.toContain(SECRET_BODY.trim());
    expect(codex.adds()).toHaveLength(0);
    expect(store.index.rows("messages").map(({ state }) => state)).toEqual(["sent"]);
  });

  it("does not coalesce edited notices", async () => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    const texts = [`${CURRENT_NOTICE} extra`, CURRENT_NOTICE.replace("list", "list --peek")];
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
    const { send } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
  });

  it.each([
    ["interrupted", "the notice that it adds", [], "accepted", null, true, true],
    [
      "interrupted",
      "a notice already there",
      [CURRENT_NOTICE],
      "refused",
      "native-notice-already-queued",
      true,
      true,
    ],
    [
      "interrupted",
      "a notice there that Codex does not start",
      [CURRENT_NOTICE],
      "refused",
      "queue-not-started",
      true,
      false,
    ],
    [
      "interrupted",
      "a notice that Codex does not start",
      [],
      "ambiguous",
      "queue-not-started",
      true,
      false,
    ],
    ["completed", "nothing", [], "accepted", null, false, true],
  ] as const)(
    "after a turn that was %s, starts the Codex queue for %s",
    async (turn, _what, queued, status, reason, starts, startable) => {
      const codex = fakeCodex(ART);
      const call = codex.client.call.bind(codex.client);
      const methods: string[] = [];
      codex.client.call = async (method, params) => {
        methods.push(method);
        switch (method) {
          case "thread/turns/list":
            return { data: [{ id: "turn-1", status: turn }] };
          case "thread/queue/list":
            return {
              data: queued.map((text) => ({
                clientUserMessageId: "earlier",
                id: "queue-1",
                input: [{ text, type: "text" }],
              })),
            };
          case "thread/queue/start":
            if (!startable) {
              throw new RpcError({ code: -32600, message: SECRET_BODY });
            }
            return {};
          default:
            return call(method, params);
        }
      };
      const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
      const wake = await send(ART_ADDRESS);
      expect(wake).toMatchObject({ status });
      expect(messageWake(store, uuid(1))?.reason ?? null).toBe(reason);
      expect(missedWake(wake)).toBe(reason === "queue-not-started" ? reason : null);
      expect(methods.at(-1) === "thread/queue/start").toBe(starts);
    },
  );

  it("wakes a Codex session again once it is rebound to a new thread", async () => {
    let codex = fakeCodex(ART);
    const { layout, send } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "coalesced" });
    // After /new the rebind moves the session; the earlier notice sits in the old thread.
    const rebound = uuid(203);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      moveSession(draft, ART_SESSION, rebound, { field: "codexResetFrom", from: [ART] });
    });
    codex = fakeCodex(rebound);
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "coalesced" });
  });

  it("logs an error raised before the queue request as failed with its cause, and retries", async () => {
    const codex = fakeCodex(ART);
    const { send, store, wakes } = await setup({ connect: () => Promise.resolve(codex.client) });
    // The adapter's own guard reads the store first after the claim.
    const append = store.append.bind(store);
    const claimed = vi.spyOn(store, "append").mockImplementation((input) => {
      const result = append(input);
      if (input.kind === "wake.claimed") {
        vi.spyOn(store, "refresh").mockImplementationOnce(() => {
          throw new StoreError("journal-busy");
        });
      }
      return result;
    });
    expect(await send(ART_ADDRESS)).toMatchObject({ reason: "journal-busy", status: "failed" });
    claimed.mockRestore();
    expect(codex.adds()).toHaveLength(0);
    expect(
      outstandingWake(store, ART_ADDRESS, { conversation: ART, session: ART_SESSION }),
    ).toBeNull();
    expect(store.index.get("wake_failures", [ART_ADDRESS])).toMatchObject({ count: 1 });
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
    expect(wakes().map(({ detail, outcome }) => ({ detail, outcome }))).toEqual([
      { detail: "journal-busy", outcome: "failed" },
      { detail: null, outcome: "accepted" },
    ]);
  });

  it("rechecks a question opened while a Codex wake is connecting", async () => {
    const codex = fakeCodex(ART);
    const { layout, send, store } = await setup({
      connect: () => {
        const writer = Store.forLayout(TEST_CONTEXT, layout);
        const asker = { conversation: ART, address: ART_ADDRESS, session: ART_SESSION };
        openQuestion(writer, asker, { id: "q-art-2", title: "Proceed?" });
        writer.close();
        return Promise.resolve(codex.client);
      },
    });
    expect(await send(ART_ADDRESS)).toMatchObject({ status: "refused" });
    expect(codex.adds()).toEqual([]);
    expect(
      outstandingWake(store, ART_ADDRESS, { conversation: ART, session: ART_SESSION }),
    ).toBeNull();
    expect(await send(ART_ADDRESS)).toMatchObject({
      reason: "recipient-question-pending",
      status: "refused",
    });
  });

  it("refuses the wake, with the reason, when the thread takes no input now", async () => {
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
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    const refused = await send(ART_ADDRESS);
    expect([refused.status, missedWake(refused)]).toEqual(["refused", "state-unavailable"]);
    expect(codex.adds()).toEqual([]);
    expect(store.index.rows("wakes")[0]?.detail).toBe("state-unavailable");
  });
});

describe("abandoned claims", () => {
  it("coalesces behind a recent claim and wakes again once the claim is abandoned", async () => {
    const { layout } = storeFixture();
    await runningClient(layout, TECH_SESSION);
    let now = Date.parse(TEST_NOW);
    const store = Store.forLayout({ clock: () => new Date(now), env: {} }, layout);
    try {
      const context = { env: {}, layout, store };
      const stuck = uuid(70);
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(71), to: TECH_ADDRESS });
      // The claiming process stopped before recording a completion.
      store.append({
        actor: { conversation: null, address: null },
        key: `wake.claimed:${stuck}`,
        kind: "wake.claimed",
        payload: {
          conversation: TECH,
          count: 1,
          harness: "claude",
          messages: [uuid(71)],
          address: TECH_ADDRESS,
          session: TECH_SESSION,
          wake: stuck,
        },
      });
      now += WAKE_HOLD_MS - 1000;
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(72), to: TECH_ADDRESS });
      expect(await wakeRecipient(context, TECH_ADDRESS)).toEqual({
        status: "coalesced",
        wake: stuck,
      });
      now += 2000;
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(73), to: TECH_ADDRESS });
      const woken = await wakeRecipient(context, TECH_ADDRESS);
      expect(woken).toMatchObject({ status: "accepted" });
      expect(woken.wake).not.toBe(stuck);
      expect(store.event(`wake.completed:${stuck}`)?.payload).toMatchObject({
        detail: "wake-claim-abandoned",
        outcome: "failed",
      });
      expect(store.index.get("wake_failures", [TECH_ADDRESS])).toMatchObject({ count: 1 });
      expect(onDisk(wakeFilePath(layout, TECH_SESSION))).toMatchObject({ count: 3 });
    } finally {
      store.close();
    }
  });
});

describe("an accepted wake whose messages stay unread", () => {
  it("holds back a later message of the same sender for a time only", async () => {
    const { layout } = storeFixture();
    await runningClient(layout, TECH_SESSION);
    let now = Date.parse(TEST_NOW);
    const store = Store.forLayout({ clock: () => new Date(now), env: {} }, layout);
    try {
      const context = { env: {}, layout, store };
      const send = (id: string) => {
        sendMessage(store, SENDER, { body: SECRET_BODY, id, to: TECH_ADDRESS });
        return wakeRecipient(context, TECH_ADDRESS);
      };
      const first = await send(uuid(71));
      expect(first.status).toBe("accepted");
      now += WAKE_HOLD_MS - 1000;
      expect(await send(uuid(72))).toEqual({ status: "coalesced", wake: first.wake });
      now += 1000;
      // Without a new message, nothing wakes the session again.
      expect(await wakeRecipient(context, TECH_ADDRESS)).toMatchObject({ status: "coalesced" });
      const again = await send(uuid(73));
      expect(again.status).toBe("accepted");
      expect(onDisk(wakeFilePath(layout, TECH_SESSION))).toMatchObject({ count: 3 });
      expect(await send(uuid(74))).toEqual({ status: "coalesced", wake: again.wake });
    } finally {
      store.close();
    }
  });
});

describe("keyed send retries", () => {
  it("wakes on a retry when the first send stored the message but its wake failed", async () => {
    const { layout } = storeFixture();
    await runningClient(layout, TECH_SESSION);
    // The first send's wake meets a busy journal after the message is stored.
    const guard = vi.spyOn(questions, "questionGuard").mockImplementationOnce(() => {
      throw new StoreError("journal-busy");
    });
    const sender = { clock: TEST_CLOCK, env: { CLAUDE_CODE_SESSION_ID: COORDINATOR }, layout };
    const request = { body: "Retry me.", key: "retry", to: TECH_ADDRESS };
    const id = keyedMessageId("game-coordinator", "retry");
    expect(await storeSend(sender, request)).toMatchObject({
      duplicate: false,
      message: { id, state: "sent" },
      wake: { evidence: { outcome: "unknown" }, status: "failed" },
    });
    expect(existsSync(wakeFilePath(layout, TECH_SESSION))).toBe(false);
    guard.mockRestore();
    expect(await storeSend(sender, request)).toMatchObject({
      duplicate: true,
      message: { id, state: "sent" },
      wake: { evidence: { outcome: "accepted" }, status: "accepted" },
    });
    expect(existsSync(wakeFilePath(layout, TECH_SESSION))).toBe(true);
    // The claimed wake covers the message for the current conversation, so a further retry wakes
    // none.
    expect(await storeSend(sender, request)).toMatchObject({
      duplicate: true,
      wake: { status: "coalesced" },
    });
    withStore(layout, (store) => {
      expect(
        store.index.rows("wakes").map(({ address, outcome }) => ({ outcome, address })),
      ).toEqual([{ outcome: "accepted", address: TECH_ADDRESS }]);
    });
  });
});
