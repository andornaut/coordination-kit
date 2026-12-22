import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { runningServer, writeTranscript } from "../../adapters/claude/testFixture.ts";
import { codexQueueTransport } from "../../adapters/codex/queue.ts";
import { NativeTimeout, RpcError } from "../../adapters/codex/rpc.ts";
import { wakeFilePath, wakeText } from "../../adapters/shared/wakeFile.ts";
import { writeWakeServerStatus } from "../../adapters/shared/wakeServer.ts";
import type { Clock } from "../../core/clock.ts";
import {
  setWorkspaceWakePaused,
  workspaceWakePaused,
} from "../../core/configuration/workspaceWake.ts";
import { holdLock, lockIsFree } from "../../core/files/lock.ts";
import { sha256Hex } from "../../core/ids.ts";
import { TEST_CLOCK, TEST_CONTEXT, TEST_NOW } from "../../core/testFixtures.ts";
import { moveSession } from "../../registry/crews.ts";
import { readRegistry, updateRegistry } from "../../registry/store.ts";
import { collectStatus } from "../../status/collect.ts";
import { Store, storeRoot } from "../db.ts";
import * as questions from "../decisions/questions.ts";
import { cancelQuestion, openQuestion, releaseHold, setHold } from "../decisions/questions.ts";
import { type RunState, sessionStates } from "../sessions/running.ts";
import { ART, COORDINATOR, fakeCodex, storeFixture, TECH, withStore } from "../testStore.ts";
import { codexWakeProof } from "./codexWakeProof.ts";
import { sendMessage, takeInbox } from "./messages.ts";
import { keyedMessageId, storeInbox, storePeekMessage, storeSend } from "./service.ts";
import { takeAll } from "./testInbox.ts";
import {
  ABANDONED_CLAIM_MS,
  claimedCodexWakeText,
  outstandingWake,
  type WakePorts,
  wakeRecipient,
} from "./wake.ts";
import { messageWake, staleServers } from "./wakeEvidence.ts";

const SENDER = { conversation: "00000000-0000-4000-8000-0000000000c1", crew: "game-coordinator" };
const TECH_CREW = "archies-dog-walks/tech";
const ART_CREW = "archies-dog-walks/art";
const TECH_SESSION = "archie-tech";
const ART_SESSION = "archie-art";
const ENTRY = "/opt/ck/cli.js";
/** A notice an earlier claim recorded, under another CLI path and root. */
const CLAIMED_INBOX = "node /old/cli.js --root /old/ws msg inbox";
const CURRENT_NOTICE = wakeText(CLAIMED_INBOX);
const SECRET_BODY = "Private body that must never reach a native transport.\n";

it("wakes a Codex session of a single-crew app in the shared Codex directory", async () => {
  const crew = "game-kit";
  const { layout, root } = storeFixture((sessions) => {
    sessions.find(({ crew }) => crew === ART_CREW)!.crew = crew;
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
    sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(1), to: crew });
    expect(
      await wakeRecipient({ env: {}, layout, ports: { connect: async () => client }, store }, crew),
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

/** The store fixture, with a running wake server for the tech crew's Claude session. */
async function setup(ports: WakePorts = {}, clock: Clock = TEST_CLOCK) {
  const fixture = storeFixture();
  await runningServer(fixture.layout, TECH_SESSION);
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
      .map(({ count, crew, detail, harness, outcome }) => ({
        count,
        detail,
        harness,
        outcome,
        crew,
      }));
  return { ...fixture, send, store, wakes };
}

describe("wakes behind an accepted wake", () => {
  const OTHER = { conversation: ART, crew: ART_CREW };

  it("coalesces a covered sender and wakes again for a new one", async () => {
    const { layout, send, store, wakes } = await setup();
    const context = { env: {}, layout, store };
    const path = wakeFilePath(layout, TECH_SESSION);
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    const first = outstandingWake(store, TECH_CREW, {
      conversation: TECH,
      session: TECH_SESSION,
    })!.id;
    expect(await send(TECH_CREW)).toEqual({ status: "coalesced", wake: first });
    // Another sender's message gets its own wake while the first is still outstanding.
    sendMessage(store, OTHER, { body: SECRET_BODY, id: uuid(90), to: TECH_CREW });
    const second = await wakeRecipient(context, TECH_CREW);
    expect(second).toMatchObject({ status: "accepted" });
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION })?.id,
    ).toBe(second.wake);
    expect(onDisk(path)).toMatchObject({ count: 3, seq: 2 });
    expect(messageWake(store, uuid(90), TECH_CREW, "sent")).toMatchObject({
      outcome: "accepted",
      reason: null,
      wake: second.wake,
    });
    // Both senders are now covered, so either coalesces.
    sendMessage(store, OTHER, { body: SECRET_BODY, id: uuid(91), to: TECH_CREW });
    expect(await wakeRecipient(context, TECH_CREW)).toEqual({
      status: "coalesced",
      wake: second.wake,
    });
    expect(messageWake(store, uuid(91), TECH_CREW, "sent")).toMatchObject({
      outcome: "coalesced",
      reason: "prior-wake-outstanding",
    });
    expect(await send(TECH_CREW)).toEqual({ status: "coalesced", wake: second.wake });
    takeAll(store, { conversation: TECH, crew: TECH_CREW }, "archie-tech");
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(wakes().map(({ outcome }) => outcome)).toEqual(["accepted", "accepted", "accepted"]);
  });

  it("guards wakes for a wake server older than the installed package", async () => {
    const { layout, send, store, wakes } = await setup();
    const installed = join(layout.root, "installed");
    const entry = join(installed, "dist", "cli.js");
    const install = (version: string) =>
      writeFileSync(join(installed, "package.json"), JSON.stringify({ version }));
    const server = await runningServer(layout, TECH_SESSION, { entry, version: "20.3.3" });
    const serve = (version: string) => writeWakeServerStatus(layout, { ...server, version });
    install("20.3.3");
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(staleServers(store)).toEqual([]);
    // The package changes under the running server: its accepted wake no longer holds later ones.
    install("20.3.4");
    const stale = await send(TECH_CREW);
    expect(stale).toMatchObject({ status: "refused" });
    expect(wakes().at(-1)).toMatchObject({ detail: "wake-server-stale", outcome: "refused" });
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(staleServers(store)).toEqual([
      {
        at: expect.any(String) as string,
        crew: TECH_CREW,
        session: TECH_SESSION,
        wake: stale.wake,
      },
    ]);
    expect(await send(TECH_CREW)).toMatchObject({ status: "refused" });
    // status reports the session, with or without the apps' Git.
    const reported = collectStatus({ io: { env: {} } }, layout.root, null).staleServers;
    expect(reported.map(({ session }) => session)).toEqual([TECH_SESSION]);
    // A restarted server records the installed version, and the next send wakes it.
    serve("20.3.4");
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(staleServers(store)).toEqual([]);
  });

  it("wakes a server that replaces itself during the changeover, then guards it", async () => {
    let now = Date.now();
    const { layout, send, store, wakes } = await setup({}, () => new Date(now));
    const entry = join(layout.root, "installed", "dist", "cli.js");
    await runningServer(layout, TECH_SESSION, {
      distSha256: "f".repeat(64),
      entry,
      replaces: true,
      version: "20.3.3",
    });
    now = statSync(entry).ctimeMs + 59_000;
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(onDisk(wakeFilePath(layout, TECH_SESSION))).toMatchObject({ seq: 1 });
    // A server that has not caught up in a minute is stale, and its wake holds no later one.
    now += 2_000;
    expect(await send(TECH_CREW)).toMatchObject({ status: "refused" });
    expect(wakes().at(-1)).toMatchObject({ detail: "wake-server-stale" });
    expect(staleServers(store)).toHaveLength(1);
  });

  it("guards a server whose dist file changed under the same version", async () => {
    const { layout, send, wakes } = await setup();
    const installed = join(layout.root, "installed");
    const entry = join(installed, "dist", "cli.js");
    await runningServer(layout, TECH_SESSION, {
      distSha256: "f".repeat(64),
      entry,
      version: "20.3.3",
    });
    writeFileSync(join(installed, "package.json"), JSON.stringify({ version: "20.3.3" }));
    expect(await send(TECH_CREW)).toMatchObject({ status: "refused" });
    expect(wakes()).toMatchObject([{ detail: "wake-server-stale", outcome: "refused" }]);
  });
});

describe("wake targets", () => {
  const TECH_2 = "archie-tech-2";
  const SECOND = uuid(200);
  const asker = { conversation: SECOND, crew: TECH_CREW, session: TECH_2 };

  /** Two Claude sessions of the tech crew; `running` start their wake servers. */
  async function crew(...running: string[]) {
    const fixture = storeFixture((sessions) => {
      sessions.push({ conversation: SECOND, crew: TECH_CREW });
    });
    for (const session of running) {
      // eslint-disable-next-line no-await-in-loop
      await runningServer(fixture.layout, session);
    }
    // Claude has the lead's conversation, so without a wake server it is assumed to run.
    const config = join(fixture.base, "claude");
    writeTranscript(join(config, "projects", "p"), TECH);
    const store = Store.forLayout(TEST_CONTEXT, fixture.layout);
    onTestFinished(() => store.close());
    const context = { env: { CLAUDE_CONFIG_DIR: config }, layout: fixture.layout, store };
    const seq = (session: string) => {
      const path = wakeFilePath(fixture.layout, session);
      return existsSync(path) ? (onDisk(path) as { seq: number }).seq : 0;
    };
    return { context, seq, store };
  }

  it("withholds only the wakes of the session whose question is pending", async () => {
    const { context, seq, store } = await crew(TECH_SESSION, TECH_2);
    openQuestion(store, asker, { id: "q-b", title: "Proceed?" });
    sendMessage(store, SENDER, { body: "Crew.", id: uuid(1), to: TECH_CREW });
    expect(await wakeRecipient(context, TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(seq(TECH_SESSION)).toBe(1);
    takeAll(store, { conversation: TECH, crew: TECH_CREW }, TECH_SESSION);
    sendMessage(store, SENDER, { body: "You.", id: uuid(2), session: TECH_2, to: TECH_CREW });
    expect(await wakeRecipient(context, TECH_CREW, TECH_2)).toMatchObject({
      reason: "recipient-question-pending",
      status: "refused",
    });
    cancelQuestion(store, asker, "q-b", "Settled");
    // The answer wakes the asker, which then takes its own message.
    expect(await wakeRecipient(context, TECH_CREW)).toMatchObject({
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
    expect(takeInbox(store, asker, members).messages.map(({ id }) => id)).toEqual([uuid(2)]);
  });

  it("keeps each session's wake apart: one neither replaces nor covers another's", async () => {
    const { context, seq, store } = await crew(TECH_SESSION, TECH_2);
    sendMessage(store, SENDER, { body: "Crew.", id: uuid(1), to: TECH_CREW });
    const lead = await wakeRecipient(context, TECH_CREW);
    expect(lead).toMatchObject({ status: "accepted" });
    // The same sender's message to the other session wakes that session.
    sendMessage(store, SENDER, { body: "You.", id: uuid(2), session: TECH_2, to: TECH_CREW });
    const other = await wakeRecipient(context, TECH_CREW, TECH_2);
    expect(other).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 1]);
    // Each wake counts only the messages offered to its session: the crew's message is the lead's.
    const count = (session: string) =>
      (onDisk(wakeFilePath(context.layout, session)) as { count: number }).count;
    expect([count(TECH_SESSION), count(TECH_2)]).toEqual([1, 1]);
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION })?.id,
    ).toBe(lead.wake);
    expect(outstandingWake(store, TECH_CREW, { conversation: SECOND, session: TECH_2 })?.id).toBe(
      other.wake,
    );
    // The lead's read settles its own wake only.
    takeAll(store, { conversation: TECH, crew: TECH_CREW }, TECH_SESSION);
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(outstandingWake(store, TECH_CREW, { conversation: SECOND, session: TECH_2 })?.id).toBe(
      other.wake,
    );
    sendMessage(store, SENDER, { body: "Again.", id: uuid(3), session: TECH_2, to: TECH_CREW });
    expect(await wakeRecipient(context, TECH_CREW, TECH_2)).toEqual({
      status: "coalesced",
      wake: other.wake,
    });
  });

  it("wakes each session with messages offered to it once a crew hold is released", async () => {
    const { context, seq, store } = await crew(TECH_SESSION, TECH_2);
    const lead = { conversation: TECH, crew: TECH_CREW };
    setHold(store, lead, { id: "h-tech", reason: "Paused.", scope: "crew" });
    sendMessage(store, SENDER, { body: "Crew.", id: uuid(1), to: TECH_CREW });
    sendMessage(store, SENDER, { body: "You.", id: uuid(2), session: TECH_2, to: TECH_CREW });
    expect(await wakeRecipient(context, TECH_CREW, TECH_2)).toMatchObject({
      reason: "recipient-hold-active",
      status: "refused",
    });
    releaseHold(store, lead, "h-tech");
    // As a hold release does: one call wakes the lead for the crew's message and the other session
    // for its own, and reports the first accepted wake.
    const woken = await wakeRecipient(context, TECH_CREW);
    expect(woken).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 1]);
    expect(store.index.get("wakes", [woken.wake!])?.session).toBe(TECH_SESSION);
    expect(await wakeRecipient(context, TECH_CREW)).toMatchObject({ status: "coalesced" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 1]);
  });

  it("wakes the session a message passes to when the session that took it has stopped", async () => {
    const { context, seq, store } = await crew(TECH_SESSION);
    sendMessage(store, SENDER, { body: "Crew.", id: uuid(1), to: TECH_CREW });
    // The second session took it while the lead looked stopped, then stopped itself.
    const states = {
      running: new Map<string, RunState>([
        [TECH_SESSION, false],
        [TECH_2, true],
      ]),
      sessions: () => [TECH_SESSION, TECH_2],
    };
    expect(takeInbox(store, asker, states).messages.map(({ id }) => id)).toEqual([uuid(1)]);
    expect(await wakeRecipient(context, TECH_CREW)).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([1, 0]);
  });

  it("offers to and wakes a session known to run before a lead assumed to run", async () => {
    const { context, seq, store } = await crew(TECH_2);
    // A question without a session withholds no session's wakes and leaves the choice alone.
    openQuestion(store, { conversation: SECOND, crew: TECH_CREW }, { id: "q-c", title: "Crew?" });
    sendMessage(store, SENDER, { body: "Crew.", id: uuid(1), to: TECH_CREW });
    expect(await wakeRecipient(context, TECH_CREW)).toMatchObject({ status: "accepted" });
    expect([seq(TECH_SESSION), seq(TECH_2)]).toEqual([0, 1]);
    const states = await sessionStates(context, readRegistry(context.layout).sessions);
    expect(states.get(TECH_SESSION)).toBe("assumed");
    const members = { running: states, sessions: () => [TECH_SESSION, TECH_2] };
    expect(takeInbox(store, asker, members, true).messages.map(({ id }) => id)).toEqual([uuid(1)]);
  });

  it("refuses a wake to a Claude session without a wake server", async () => {
    const { context, seq, store } = await crew();
    sendMessage(store, SENDER, { body: "Crew.", id: uuid(1), to: TECH_CREW });
    expect(await wakeRecipient(context, TECH_CREW)).toMatchObject({
      reason: "manual-inbox-required",
      status: "refused",
    });
    expect(seq(TECH_SESSION)).toBe(0);
  });
});

describe("Claude wakes", () => {
  it("writes the wake file once per outstanding wake with no payload, and again after a pull", async () => {
    const { layout, send, store, wakes } = await setup();
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    const path = wakeFilePath(layout, TECH_SESSION);
    expect(onDisk(path)).toEqual({ count: 1, schema: 2, seq: 1, session: TECH_SESSION });
    expect(readFileSync(path, "utf8")).not.toContain("Private body");
    expect(await send(TECH_CREW)).toMatchObject({ status: "coalesced" });
    expect(onDisk(path)).toEqual({ count: 1, schema: 2, seq: 1, session: TECH_SESSION });
    takeAll(store, { conversation: TECH, crew: TECH_CREW }, "archie-tech");
    expect(
      outstandingWake(store, TECH_CREW, { conversation: TECH, session: TECH_SESSION }),
    ).toBeNull();
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(onDisk(path)).toEqual({ count: 1, schema: 2, seq: 2, session: TECH_SESSION });
    expect(wakes()).toEqual([
      { count: 1, detail: null, harness: "claude", outcome: "accepted", crew: TECH_CREW },
      { count: 1, detail: null, harness: "claude", outcome: "accepted", crew: TECH_CREW },
    ]);
  });

  it("wakes a Claude session again once a /clear has moved it to a new conversation", async () => {
    const { layout, send, store } = await setup();
    const path = wakeFilePath(layout, TECH_SESSION);
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(await send(TECH_CREW)).toMatchObject({ status: "coalesced" });
    const cleared = uuid(202);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      moveSession(draft, TECH_SESSION, cleared, { field: "clearedFrom", from: [TECH] });
    });
    // The wake went to the earlier conversation, so the same sender's next message wakes again.
    expect(await send(TECH_CREW)).toMatchObject({ status: "accepted" });
    expect(onDisk(path)).toEqual({ count: 3, schema: 2, seq: 2, session: TECH_SESSION });
    expect(await send(TECH_CREW)).toMatchObject({ status: "coalesced" });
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
    const sent = await storeSend(sender, { body: "Queued work.", key: "queued", to: ART_CREW });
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
    expect(await storeInbox(recipient, { peek: true })).toMatchObject({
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
    const { layout, send, store } = await setup({ connect: async () => codex.client });
    const sending = send(ART_CREW);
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
    const { layout, send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    const accepted = await send(ART_CREW);
    expect(accepted).toMatchObject({ status: "accepted" });
    const claim = store.event(`wake.claimed:${accepted.wake}`);
    const inbox = `node ${ENTRY} --root ${layout.root} msg inbox`;
    const notice = wakeText(inbox);
    expect(claim?.payload).toMatchObject({
      count: 1,
      inbox,
      messages: [uuid(1)],
      textFormat: "action-v5",
    });
    const completion = store.event(`wake.completed:${accepted.wake}`);
    const receiptPath = join(storeRoot(layout), "wake", "codex", `${accepted.wake}.json`);
    expect(codexWakeProof(completion)).toEqual({
      queueId: `queue-${accepted.wake}`,
      receiptSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      recipient: ART,
      status: "accepted",
      textSha256: sha256Hex(notice),
    });
    // The stored completion makes the receipt and its lock redundant.
    expect(existsSync(receiptPath)).toBe(false);
    expect(existsSync(`${receiptPath}.lock`)).toBe(false);
    expect(JSON.stringify(completion)).not.toContain(SECRET_BODY.trim());
    expect(codexWakeProof({ ...completion!, key: `wake.completed:${uuid(99)}` })).toBeUndefined();
    expect(
      codexWakeProof({ ...completion!, payload: { ...completion!.payload, outcome: "failed" } }),
    ).toBeUndefined();
    expect(await send(ART_CREW)).toMatchObject({ status: "coalesced" });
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
      outstandingWake(store, ART_CREW, { conversation: ART, session: ART_SESSION }),
    ).not.toBeNull();
  });

  it("replays the exact durable Codex proof after the CLI path and root change", async () => {
    const format = "action-v5";
    const expected = CURRENT_NOTICE;
    const { layout, store } = await setup();
    const id = uuid(50);
    const actor = { conversation: null, crew: null };
    store.append({
      actor,
      key: `wake.claimed:${id}`,
      kind: "wake.claimed",
      payload: {
        conversation: ART,
        count: 1,
        harness: "codex",
        crew: ART_CREW,
        inbox: CLAIMED_INBOX,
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
        crew: ART_CREW,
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
      expect(() =>
        claimedCodexWakeText({ ...claim, payload: { ...claim.payload, inbox: null } }),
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
        to: ART_CREW,
      });
      expect(
        await wakeRecipient(
          {
            env: {},
            layout,
            store: restored,
            ports: { connect: () => Promise.resolve(codex.client) },
          },
          ART_CREW,
        ),
      ).toEqual({ status: "coalesced", wake: id });
      expect(messageWake(restored, later, ART_CREW, "sent")).toMatchObject({
        outcome: "coalesced",
        wake: id,
      });
      // Only the running check reaches Codex.
      expect(codex.calls.map(({ method }) => method)).toEqual(["thread/loaded/list"]);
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
  ] as const)("keeps a wake refused when queue inventory is %s", async (reason, page) => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    codex.client.call = async (method, params) =>
      method === "thread/queue/list" ? page() : call(method, params);
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_CREW)).toMatchObject({ status: "refused" });
    const evidence = messageWake(store, uuid(1), ART_CREW, "sent");
    expect(evidence).toMatchObject({
      nextAction: "take-at-safe-boundary",
      outcome: "refused",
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
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_CREW)).toMatchObject({ status: "refused" });
    expect(messageWake(store, uuid(1), ART_CREW, "sent")).toMatchObject({
      nextAction: "take-at-safe-boundary",
      outcome: "refused",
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
    const { send } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_CREW)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
  });

  it("wakes a Codex session again once it is rebound to a new thread", async () => {
    let codex = fakeCodex(ART);
    const { layout, send } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_CREW)).toMatchObject({ status: "accepted" });
    expect(await send(ART_CREW)).toMatchObject({ status: "coalesced" });
    // After /new the rebind moves the session; the earlier notice sits in the old thread.
    const rebound = uuid(203);
    updateRegistry(TEST_CLOCK, layout, 1, (draft) => {
      moveSession(draft, ART_SESSION, rebound, { field: "codexResetFrom", from: [ART] });
    });
    codex = fakeCodex(rebound);
    expect(await send(ART_CREW)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
    expect(await send(ART_CREW)).toMatchObject({ status: "coalesced" });
  });

  it("logs a native refusal as failed and leaves nothing outstanding for the next send", async () => {
    const codex = fakeCodex(ART, () => {
      throw new RpcError({ code: -32600, message: "refused" }, "thread/queue/add");
    });
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    const classified = await send(ART_CREW);
    expect(classified).toMatchObject({ status: "failed" });
    expect(codexWakeProof(store.event(`wake.completed:${classified.wake}`))).toMatchObject({
      recipient: ART,
      status: "rejected",
    });
    expect(
      outstandingWake(store, ART_CREW, { conversation: ART, session: ART_SESSION }),
    ).toBeNull();
    expect(await send(ART_CREW)).toMatchObject({ status: "failed" });
    expect(codex.adds()).toHaveLength(2);
  });

  it("keeps an ambiguous native send outside terminal proof", async () => {
    const codex = fakeCodex(ART, () => {
      throw new NativeTimeout("unknown outcome");
    });
    const { layout, send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    const { status, wake } = await send(ART_CREW);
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
    const { send, store, wakes } = await setup({ connect: () => Promise.resolve(codex.client) });
    const event = store.event.bind(store);
    const lookup = vi
      .spyOn(store, "event")
      .mockImplementation((key) => (key.startsWith("wake.claimed:") ? undefined : event(key)));
    expect(await send(ART_CREW)).toMatchObject({
      reason: "wake-claim-unavailable",
      status: "failed",
    });
    lookup.mockRestore();
    expect(codex.adds()).toHaveLength(0);
    expect(
      outstandingWake(store, ART_CREW, { conversation: ART, session: ART_SESSION }),
    ).toBeNull();
    expect(store.index.get("wake_failures", [ART_CREW])).toMatchObject({ count: 1 });
    expect(await send(ART_CREW)).toMatchObject({ status: "accepted" });
    expect(codex.adds()).toHaveLength(1);
    expect(wakes().map(({ detail, outcome }) => ({ detail, outcome }))).toEqual([
      { detail: "wake-claim-unavailable", outcome: "failed" },
      { detail: null, outcome: "accepted" },
    ]);
  });

  it("guards a wake to the session with a pending store question", async () => {
    const codex = fakeCodex(ART);
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    const asker = { conversation: ART, crew: ART_CREW, session: ART_SESSION };
    openQuestion(store, asker, { id: "q-art-1", title: "Proceed?" });
    expect(await send(ART_CREW)).toMatchObject({
      reason: "recipient-question-pending",
      status: "refused",
    });
    expect(codex.adds()).toEqual([]);
  });

  it("refuses a wake to a thread that is not a root thread", async () => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    codex.client.call = async (method, params) => {
      const reply = (await call(method, params)) as { thread?: object };
      return method === "thread/read"
        ? { thread: { ...reply.thread, parentThreadId: TECH } }
        : reply;
    };
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_CREW)).toMatchObject({ status: "refused" });
    expect(store.index.rows("wakes")[0]?.detail).toBe("input-unavailable");
    expect(codex.adds()).toEqual([]);
  });

  it("rechecks a crew hold set while a Codex wake is connecting", async () => {
    const codex = fakeCodex(ART);
    const { layout, send, store } = await setup({
      connect: () => {
        const writer = Store.forLayout(TEST_CONTEXT, layout);
        setHold(
          writer,
          { conversation: ART, crew: ART_CREW },
          {
            id: "art-held",
            reason: "User paused.",
            scope: "crew",
          },
        );
        writer.close();
        return Promise.resolve(codex.client);
      },
    });
    expect(await send(ART_CREW)).toMatchObject({ status: "refused" });
    expect(codex.adds()).toEqual([]);
    expect(
      outstandingWake(store, ART_CREW, { conversation: ART, session: ART_SESSION }),
    ).toBeNull();
    expect(await send(ART_CREW)).toMatchObject({
      reason: "recipient-hold-active",
      status: "refused",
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
    const { send, store } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_CREW)).toMatchObject({ status: "refused" });
    expect(codex.adds()).toEqual([]);
    expect(store.index.rows("wakes")[0]?.detail).toBe("state-unavailable");
  });

  it.each([
    ["accepts an idle thread with no turn yet", { type: "idle" }, true, [], "accepted"],
    [
      "refuses an active thread with no turn",
      { activeFlags: [], type: "active" },
      true,
      [],
      "refused",
    ],
    ...(["completed", "interrupted", "failed"] as const).map(
      (turn) =>
        [
          `accepts an idle thread whose latest turn is ${turn}`,
          { type: "idle" },
          true,
          [turn],
          "accepted",
        ] as const,
    ),
    [
      "refuses an idle thread whose latest turn still reads as in progress",
      { type: "idle" },
      true,
      ["inProgress"],
      "refused",
    ],
    [
      "accepts an active thread whose latest turn runs",
      { activeFlags: [], type: "active" },
      true,
      ["inProgress"],
      "accepted",
    ],
    [
      "refuses an active thread whose latest turn ended",
      { activeFlags: [], type: "active" },
      true,
      ["completed"],
      "refused",
    ],
    ["refuses a thread without the direct-input flag", { type: "idle" }, undefined, [], "refused"],
  ] as const)("%s", async (_name, status, canAcceptDirectInput, turns, outcome) => {
    const codex = fakeCodex(ART);
    const call = codex.client.call.bind(codex.client);
    codex.client.call = (method, params) =>
      method === "thread/read"
        ? Promise.resolve({
            thread: { canAcceptDirectInput, id: ART, parentThreadId: null, source: "cli", status },
          })
        : method === "thread/turns/list"
          ? Promise.resolve({ data: turns.map((turn, n) => ({ id: `turn-${n}`, status: turn })) })
          : call(method, params);
    const { send } = await setup({ connect: () => Promise.resolve(codex.client) });
    expect(await send(ART_CREW)).toMatchObject({ status: outcome });
    expect(codex.adds()).toHaveLength(outcome === "accepted" ? 1 : 0);
  });
});

describe("abandoned claims", () => {
  it("coalesces behind a recent claim and wakes again once the claim is abandoned", async () => {
    const { layout } = storeFixture();
    await runningServer(layout, TECH_SESSION);
    let now = Date.parse(TEST_NOW);
    const store = Store.forLayout({ clock: () => new Date(now), env: {} }, layout);
    try {
      const context = { env: {}, layout, store };
      const stuck = uuid(70);
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(71), to: TECH_CREW });
      // The claiming process stopped before recording a completion.
      store.append({
        actor: { conversation: null, crew: null },
        key: `wake.claimed:${stuck}`,
        kind: "wake.claimed",
        payload: {
          conversation: TECH,
          count: 1,
          harness: "claude",
          messages: [uuid(71)],
          crew: TECH_CREW,
          session: TECH_SESSION,
          wake: stuck,
        },
      });
      now += ABANDONED_CLAIM_MS - 1000;
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(72), to: TECH_CREW });
      expect(await wakeRecipient(context, TECH_CREW)).toEqual({ status: "coalesced", wake: stuck });
      now += 2000;
      sendMessage(store, SENDER, { body: SECRET_BODY, id: uuid(73), to: TECH_CREW });
      const woken = await wakeRecipient(context, TECH_CREW);
      expect(woken).toMatchObject({ status: "accepted" });
      expect(woken.wake).not.toBe(stuck);
      expect(store.event(`wake.completed:${stuck}`)?.payload).toMatchObject({
        detail: "wake-claim-abandoned",
        outcome: "failed",
      });
      expect(store.index.get("wake_failures", [TECH_CREW])).toMatchObject({ count: 1 });
      expect(onDisk(wakeFilePath(layout, TECH_SESSION))).toMatchObject({ count: 3 });
    } finally {
      store.close();
    }
  });
});

describe("keyed send retries", () => {
  it("wakes on a retry when the first send stored the message but its wake threw", async () => {
    const { layout } = storeFixture();
    await runningServer(layout, TECH_SESSION);
    // The first send's wake throws in its store guard, after the message is stored.
    const guard = vi.spyOn(questions, "questionHoldGuard").mockImplementationOnce(() => {
      throw new Error("guard unavailable");
    });
    const sender = { clock: TEST_CLOCK, env: { CLAUDE_CODE_SESSION_ID: COORDINATOR }, layout };
    const request = { body: "Retry me.", key: "retry", to: TECH_CREW };
    const id = keyedMessageId("game-coordinator", "retry");
    await expect(storeSend(sender, request)).rejects.toThrow("guard unavailable");
    expect(existsSync(wakeFilePath(layout, TECH_SESSION))).toBe(false);
    guard.mockRestore();
    expect(await storeSend(sender, request)).toMatchObject({
      duplicate: true,
      message: { id, state: "sent" },
      wake: { evidence: { outcome: "accepted" }, status: "accepted" },
    });
    expect(existsSync(wakeFilePath(layout, TECH_SESSION))).toBe(true);
    // The claimed wake covers the message for the current conversation, so a further retry wakes none.
    expect(await storeSend(sender, request)).toMatchObject({
      duplicate: true,
      wake: { status: "coalesced" },
    });
    withStore(layout, (store) => {
      expect(store.index.rows("wakes").map(({ crew, outcome }) => ({ outcome, crew }))).toEqual([
        { outcome: "accepted", crew: TECH_CREW },
      ]);
    });
  });
});
