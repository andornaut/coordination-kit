import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { Clock } from "../../core/clock.ts";
import { MEMORY, Store } from "../db.ts";
import { openQuestion, recordQuestionAnswer } from "../decisions/questions.ts";
import { SECRET_SHAPES, secretShape } from "../secrets.ts";
import { recordHistoricalRetention } from "../testStore.ts";
import { finishWork, startWork } from "../work-records/work.ts";
import { messageDecision } from "./decisions.ts";
import {
  closeMessage,
  messageHistory,
  messageStatus,
  messageWithBody,
  peekInbox,
  readInbox,
  sendMessage,
  transferMessage,
} from "./messages.ts";

const COORDINATOR = { nativeId: "00000000-0000-4000-8000-00000000000a", role: "game-coordinator" };
const TECH = { nativeId: "00000000-0000-4000-8000-00000000000b", role: "archies-dog-walks/tech" };
const ART = { nativeId: "00000000-0000-4000-8000-00000000000c", role: "archies-dog-walks/art" };
const ID = "00000000-0000-4000-8000-000000000101";
const OTHER = "00000000-0000-4000-8000-000000000102";

function clock(): Clock {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 10, 18, 12, 0, tick++));
}

function open(): Store {
  return Store.open(clock(), MEMORY);
}

function send(store: Store, id = ID, body = "Please review.\n") {
  return sendMessage(store, COORDINATOR, {
    body,
    id,
    links: [{ kind: "work", ref: "ck-0017" }],
    to: TECH.role,
  });
}

it("transfers a historically retained original to live work with addressed acceptance", () => {
  const store = open();
  const recipient = { nativeId: null, role: TECH.role };
  const owner = { nativeId: null, role: ART.role };
  const ref = { id: "adw-0020", repository: "archies-dog-walks" };
  const authority = { registeredRoles: new Set([TECH.role, ART.role]), workOwner: () => ART.role };
  const target = {
    evidence: ["evidence:handoff"],
    kind: "work" as const,
    ref: "archies-dog-walks:adw-0020",
  };
  sendMessage(
    store,
    { nativeId: null, role: COORDINATOR.role },
    {
      body: "Please review.",
      id: ID,
      to: TECH.role,
    },
  );
  expect(() => transferMessage(store, recipient, authority, ID, target)).toThrow(
    "message-collect-required",
  );
  recordHistoricalRetention(store, recipient, ID, {
    nextBoundary: "Next scheduled review",
    owner: ART.role,
    reason: "Waiting for capture",
  });
  expect(messageStatus(store, ID).state).toBe("delivered");
  startWork(store, owner, { owner: ART.role, parent: null, ref });
  readInbox(store, recipient);
  expect(() => transferMessage(store, recipient, authority, ID, target)).toThrow(
    "message-transfer-acceptance-required",
  );
  sendMessage(store, owner, {
    body: "The exact action is now tracked in my work item.",
    id: OTHER,
    links: [
      { kind: "event-kind", ref: "message-transfer-accepted" },
      { kind: "work", ref: target.ref },
      { kind: "message", ref: ID },
    ],
    to: TECH.role,
  });
  const question = "q-before-transfer";
  openQuestion(store, recipient, { id: question, message: ID, title: "Inspect?" });
  const accepted = { ...target, acceptance: OTHER };
  expect(() => transferMessage(store, recipient, authority, ID, accepted)).toThrow(
    "message-transfer-acceptance-required",
  );
  readInbox(store, recipient);
  const head = store.head().seq;
  expect(transferMessage(store, recipient, authority, ID, accepted)).toMatchObject({
    duplicate: false,
    message: {
      state: "handled",
      transfer: { acceptance: OTHER, kind: "work", owner: ART.role, ref: target.ref },
    },
  });
  expect(store.head().seq).toBe(head + 1);
  expect(transferMessage(store, recipient, authority, ID, accepted).duplicate).toBe(true);
  expect(transferMessage(store, recipient, authority, ID, accepted).message.state).toBe("handled");
  expect(() => transferMessage(store, recipient, authority, ID, target)).toThrow("already-closed");
  const reopened = Store.fromEvents(clock(), store.events());
  try {
    expect(transferMessage(reopened, recipient, authority, ID, accepted).duplicate).toBe(true);
    recordQuestionAnswer("fixture", reopened, recipient, question, { text: "Inspect only." });
    expect(() => closeMessage(reopened, recipient, ID, { question })).toThrow("already-closed");
    expect(() => closeMessage(reopened, owner, ID, { question })).toThrow("not-recipient");
    expect(messageStatus(reopened, ID).transfer?.owner).toBe(ART.role);
  } finally {
    reopened.close();
  }
  finishWork(store, ART, { owner: ART.role, ref });
  expect(transferMessage(store, recipient, authority, ID, accepted).duplicate).toBe(true);
  store.close();
});

it("transfers to live work whoever started it, and refuses finished work", () => {
  const store = open();
  try {
    const operator = { nativeId: null, role: "coordination-kit/operator" };
    const authority = { registeredRoles: new Set([TECH.role]), workOwner: () => TECH.role };
    const starters = [
      ["adw-0030", operator],
      ["adw-0031", ART],
    ] as const;
    for (const [n, [work, starter]] of starters.entries()) {
      const id = `00000000-0000-4000-8000-00000000011${n}`;
      sendMessage(store, COORDINATOR, { body: "Track this.", id, to: TECH.role });
      readInbox(store, TECH);
      const ref = { id: work, repository: "archies-dog-walks" };
      const target = {
        evidence: ["evidence:tracked"],
        kind: "work" as const,
        ref: `archies-dog-walks:${work}`,
      };
      startWork(store, starter, { owner: TECH.role, parent: null, ref });
      expect(transferMessage(store, TECH, authority, id, target).message).toMatchObject({
        state: "handled",
        transfer: { kind: "work", owner: TECH.role, ref: target.ref },
      });
    }
    const ref = { id: "adw-0032", repository: "archies-dog-walks" };
    sendMessage(store, COORDINATOR, { body: "Too late.", id: OTHER, to: TECH.role });
    readInbox(store, TECH);
    startWork(store, operator, { owner: TECH.role, parent: null, ref });
    finishWork(store, operator, { owner: TECH.role, ref });
    expect(() =>
      transferMessage(store, TECH, authority, OTHER, {
        evidence: ["evidence:tracked"],
        kind: "work",
        ref: "archies-dog-walks:adw-0032",
      }),
    ).toThrow("message-transfer-target-not-live");
  } finally {
    store.close();
  }
});

it("transfers a collected declared original to a live declared successor", () => {
  const store = open();
  try {
    const sender = { nativeId: null, role: COORDINATOR.role };
    sendMessage(store, sender, { body: "Original", id: ID, to: TECH.role });
    sendMessage(store, sender, {
      body: "Follow-up",
      id: OTHER,
      links: [{ kind: "reply", ref: ID }],
      to: TECH.role,
    });
    readInbox(store, TECH);
    const authority = { registeredRoles: new Set([TECH.role]), workOwner: () => TECH.role };
    expect(
      transferMessage(store, TECH, authority, ID, {
        evidence: ["evidence:follow-up"],
        kind: "message",
        ref: OTHER,
      }),
    ).toMatchObject({
      duplicate: false,
      message: { senderVerification: "declared", state: "superseded", supersededBy: OTHER },
    });
  } finally {
    store.close();
  }
});

it("preserves legacy delivery uncertainty without requiring a sender decision for transfer", () => {
  const store = open();
  try {
    for (const id of [ID, OTHER]) {
      store.append({
        actor: COORDINATOR,
        key: `msg.imported:${id}`,
        kind: "msg.imported",
        payload: {
          body: "Legacy original",
          bodySha256: createHash("sha256").update("Legacy original").digest("hex"),
          createdAt: "2026-11-18T12:00:00.000Z",
          from: ART.role,
          id,
          links: id === OTHER ? [{ kind: "reply", ref: ID }] : [],
          state: "sent",
          to: TECH.role,
          unconfirmed: true,
        },
      });
    }
    const authority = { registeredRoles: new Set([TECH.role]), workOwner: () => TECH.role };
    const target = { evidence: ["evidence:legacy"], kind: "message" as const, ref: OTHER };
    expect(() => transferMessage(store, TECH, authority, ID, target)).toThrow(
      "message-collect-required",
    );
    readInbox(store, TECH);
    expect(transferMessage(store, TECH, authority, ID, target).message).toMatchObject({
      state: "superseded",
      supersededBy: OTHER,
      unconfirmed: true,
    });
    expect(messageStatus(store, OTHER).unconfirmed).toBe(true);
  } finally {
    store.close();
  }
});

it("rejects a collected import with a mismatched digest without changing the original", () => {
  const store = open();
  try {
    store.append({
      actor: COORDINATOR,
      key: `msg.imported:${ID}`,
      kind: "msg.imported",
      payload: {
        id: ID,
        body: "Original",
        bodySha256: "0".repeat(64),
        state: "sent",
        to: TECH.role,
        links: [],
      },
    });
    readInbox(store, TECH);
    const before = store.head();
    expect(() => openQuestion(store, TECH, { message: ID, title: "Inspect?" })).toThrow(
      "message-body-mismatch",
    );
    expect(store.head()).toEqual(before);
  } finally {
    store.close();
  }
});

it("allows routine closure while a linked question remains pending", () => {
  const store = open();
  try {
    send(store);
    readInbox(store, TECH);
    openQuestion(store, TECH, { id: "q-pending", message: ID, title: "Which follow-up?" });
    expect(closeMessage(store, TECH, ID).message.state).toBe("handled");
    expect(store.index.get("questions", ["q-pending"])?.state).toBe("pending");
  } finally {
    store.close();
  }
});

it("transfers to an exact pending question without changing the decision", () => {
  const store = open();
  try {
    const recipient = { nativeId: null, role: TECH.role };
    send(store);
    readInbox(store, recipient);
    const question = "q-transfer-pending";
    openQuestion(store, recipient, { id: question, title: "Which policy applies?" });
    const authority = { registeredRoles: new Set([TECH.role]), workOwner: () => TECH.role };
    expect(
      transferMessage(store, recipient, authority, ID, {
        evidence: ["evidence:pending-question"],
        kind: "question",
        ref: question,
      }).message,
    ).toMatchObject({ state: "handled", transfer: { ref: question } });
    expect(store.index.get("questions", [question])?.state).toBe("pending");
  } finally {
    store.close();
  }
});

describe("sendMessage", () => {
  it("commits the original with its body hash and links, sent and wake-pending", () => {
    const store = open();
    const { duplicate, message } = send(store);
    expect(duplicate).toBe(false);
    expect(message).toMatchObject({
      bodySha256: createHash("sha256").update("Please review.\n").digest("hex"),
      from: "game-coordinator",
      id: ID,
      links: [{ kind: "work", ref: "ck-0017" }],
      state: "sent",
      to: "archies-dog-walks/tech",
      unconfirmed: false,
    });
    expect(message).not.toHaveProperty("body");
    expect(messageWithBody(store, ID).body).toBe("Please review.\n");
    expect(messageStatus(store, ID)).not.toHaveProperty("body");
    expect(store.index.get("wake_state", [TECH.role])?.pending).toBe(1);
    expect(store.events().map((event) => event.key)).toEqual([`msg.sent:${ID}`]);
  });

  it("returns the first original for the same sender and recipient, and refuses other reuse", () => {
    const store = open();
    send(store);
    expect(send(store).duplicate).toBe(true);
    // The first write wins: a retry with a different body returns the stored original.
    const retried = send(store, ID, "Changed.\n");
    expect(retried).toMatchObject({ duplicate: true, message: { id: ID } });
    expect(messageWithBody(store, ID).body).toBe("Please review.\n");
    expect(store.events()).toHaveLength(1);
    expect(() =>
      sendMessage(store, COORDINATOR, { body: "Please review.\n", id: ID, to: ART.role }),
    ).toThrow("id-conflict");
    expect(() =>
      sendMessage(store, ART, {
        body: "Please review.\n",
        id: ID,
        links: [{ kind: "work", ref: "ck-0017" }],
        to: TECH.role,
      }),
    ).toThrow("id-conflict");
  });

  it("refuses invalid IDs, roles, links, empty and oversized bodies", () => {
    const store = open();
    expect(() =>
      sendMessage(store, COORDINATOR, { body: "x", id: "bad id", to: TECH.role }),
    ).toThrow("invalid-id");
    expect(() => sendMessage(store, COORDINATOR, { body: "x", id: ID, to: "Bad Role" })).toThrow(
      "invalid-role",
    );
    expect(() => sendMessage(store, COORDINATOR, { body: "", id: ID, to: TECH.role })).toThrow(
      "empty-body",
    );
    expect(() =>
      sendMessage(store, COORDINATOR, {
        body: "x".repeat(1024 * 1024 + 1),
        id: ID,
        to: TECH.role,
      }),
    ).toThrow("body-too-large");
    expect(() =>
      sendMessage(store, COORDINATOR, {
        body: "x",
        id: ID,
        links: [{ kind: "Work", ref: "x" }],
        to: TECH.role,
      }),
    ).toThrow("invalid-link");
  });
});

describe("secret-shaped bodies", () => {
  // Test strings are assembled at run time so no token shape appears in the source.
  const repeat = (unit: string, count: number) => unit.repeat(count);
  const shaped: Record<string, string> = {
    "anthropic-key": ["sk", "ant", repeat("a1", 16)].join("-"),
    "aws-access-key": ["AK", "IA", repeat("Q", 16)].join(""),
    "bearer-token": `Authorization: ${["Bea", "rer"].join("")} ${repeat("x9", 16)}`,
    "github-token": `${["gh", "p_"].join("")}${repeat("A1", 20)}`,
    "google-api-key": `${["AI", "za"].join("")}${repeat("b", 35)}`,
    jwt: [`${"ey"}J${repeat("h", 10)}`, `${"ey"}J${repeat("p", 10)}`, repeat("s", 12)].join("."),
    "npm-token": `${["np", "m_"].join("")}${repeat("c", 36)}`,
    "openai-key": `${["s", "k-"].join("")}${repeat("d", 40)}`,
    "private-key": `${repeat("-", 5)}BEGIN OPENSSH ${["PRIV", "ATE"].join("")} KEY${repeat("-", 5)}`,
    "slack-token": `${["xo", "xb"].join("")}-${repeat("1", 12)}`,
    "url-credentials": `https://user:${repeat("p", 8)}@example.invalid/`,
  };

  it("names a shape for every pattern and refuses the send without writing", () => {
    const store = open();
    expect(Object.keys(shaped).sort()).toEqual(SECRET_SHAPES.map((shape) => shape.name).sort());
    for (const [name, sample] of Object.entries(shaped)) {
      expect(secretShape(`context ${sample} context`), name).toBe(name);
      expect(() => send(store, ID, `Here: ${sample}\n`), name).toThrow("secret-shaped-body");
    }
    expect(store.events()).toHaveLength(0);
  });

  it("accepts ordinary coordination text", () => {
    for (const body of [
      "Reason tokens: outbox-unreadable, cli-error.",
      "Use the credential reference faramir://home/router/admin.",
      "Commit 0123456789abcdef0123456789abcdef01234567 is on main.",
      "https://github.com/andornaut/coordination-kit/blob/main/docs/reference/store.md",
    ]) {
      expect(secretShape(body), body).toBeNull();
    }
  });
});

describe("message lifecycle", () => {
  it("delivers on the recipient's own read once, and clears its wake state", () => {
    const store = open();
    send(store);
    send(store, OTHER, "Second.\n");
    expect(readInbox(store, COORDINATOR).messages).toEqual([]);
    const first = readInbox(store, TECH);
    expect(first.messages.map((message) => [message.id, message.state, message.body])).toEqual([
      [ID, "delivered", "Please review.\n"],
      [OTHER, "delivered", "Second.\n"],
    ]);
    const events = store.events().length;
    expect(readInbox(store, TECH)).toEqual(first);
    expect(store.events()).toHaveLength(events);
    expect(store.index.get("wake_state", [TECH.role])).toMatchObject({
      outstanding: null,
      pending: 0,
    });
  });

  it("lets only the recipient close its messages", () => {
    const store = open();
    send(store);
    expect(() => closeMessage(store, COORDINATOR, ID)).toThrow("not-recipient");
    expect(() => closeMessage(store, ART, ID)).toThrow("not-recipient");
    expect(() => closeMessage(store, TECH, OTHER)).toThrow("missing");
    expect(messageStatus(store, ID).state).toBe("sent");
  });

  it("collects only the exact original when closing and repeats its disposition as a no-op", () => {
    const store = open();
    send(store);
    send(store, OTHER);
    store.append({
      actor: COORDINATOR,
      key: "wake.claimed:fixture",
      kind: "wake.claimed",
      payload: {
        conversation: TECH.nativeId,
        count: 2,
        harness: "codex",
        role: TECH.role,
        wake: "fixture-wake",
      },
    });
    const closed = closeMessage(store, TECH, ID, {
      evidence: ["commit:abc123", "commit:abc123"],
      work: "ck-0017",
    });
    expect(closed.duplicate).toBe(false);
    expect(closed.message).toMatchObject({
      evidence: ["commit:abc123"],
      state: "handled",
      supersededBy: null,
      work: "ck-0017",
    });
    expect(closed.message.deliveredAt).not.toBeNull();
    expect(closed.message.closedAt).not.toBeNull();
    expect(messageStatus(store, OTHER)).toMatchObject({ deliveredAt: null, state: "sent" });
    expect(store.index.get("wake_state", [TECH.role])).toMatchObject({
      outstanding: "fixture-wake",
      pending: 1,
    });
    const receipt = store.events().at(-2);
    expect(receipt).toMatchObject({
      actor: TECH,
      kind: "msg.collected",
      payload: { id: ID, role: TECH.role },
    });
    const head = store.head();
    expect(
      closeMessage(store, TECH, ID, { evidence: ["commit:abc123"], work: "ck-0017" }).duplicate,
    ).toBe(true);
    expect(store.head()).toEqual(head);
    expect(() => closeMessage(store, TECH, ID, { work: "ck-0018" })).toThrow("already-closed");
    expect(store.events().filter((event) => event.kind === "msg.closed")).toHaveLength(1);
  });

  it("reuses a local inbox read to close a historically retained original after replay", () => {
    const store = open();
    const local = { nativeId: null, role: TECH.role };
    send(store);
    readInbox(store, local);
    const read = store.head().seq;
    send(store, OTHER);
    const retention = { nextBoundary: "Review", owner: TECH.role, reason: "Check colour" };
    recordHistoricalRetention(store, local, ID, retention);
    store.index.remove("messages", [ID]);
    store.rebuild();
    expect(messageStatus(store, ID).state).toBe("delivered");
    expect(closeMessage(store, local, ID).message.state).toBe("handled");
    expect(store.events({ afterSeq: read }).map(({ kind }) => kind)).toEqual([
      "msg.sent",
      "msg.retained",
      "msg.closed",
    ]);
    expect(messageStatus(store, OTHER).state).toBe("sent");
    expect(store.index.get("wake_state", [TECH.role])?.pending).toBe(1);
    store.close();
  });

  it("requires a fresh native collection after a local inbox read", () => {
    const store = open();
    send(store);
    readInbox(store, { nativeId: null, role: TECH.role });
    expect(() => closeMessage(store, { ...TECH, worker: "helper" }, ID)).toThrow(
      "message-collect-required",
    );
    closeMessage(store, TECH, ID);
    expect(store.event(`msg.collected:${ID}`)).toMatchObject({
      actor: TECH,
      kind: "msg.collected",
    });
    store.close();
  });

  it("returns no legacy decision for an open original without a prompt receipt", () => {
    const store = open();
    const { bodySha256, from, id, to } = send(store).message;
    const original = { bodySha256, from, id, open: true, sentSeq: store.head().seq, to };
    expect(messageDecision(store, original)).toBeUndefined();
    store.close();
  });

  it("recollects a worker-attributed read without changing the delivery state", () => {
    const store = open();
    send(store);
    const worker = { ...TECH, worker: "fixture-worker" };
    readInbox(store, worker);
    expect(() => closeMessage(store, worker, ID)).toThrow("message-collect-required");
    expect(readInbox(store, TECH).messages[0]).toMatchObject({ state: "delivered" });
    expect(messageStatus(store, ID)).toMatchObject({ state: "delivered" });
    expect(closeMessage(store, worker, ID).message.state).toBe("handled");
    store.close();
  });

  it("supersedes only with an existing other message", () => {
    const store = open();
    send(store);
    expect(() => closeMessage(store, TECH, ID, { supersededBy: ID })).toThrow(
      "invalid-superseded-by",
    );
    expect(() => closeMessage(store, TECH, ID, { supersededBy: OTHER })).toThrow(
      "invalid-superseded-by",
    );
    send(store, OTHER, "Newer.\n");
    expect(closeMessage(store, TECH, ID, { supersededBy: OTHER }).message).toMatchObject({
      state: "superseded",
      supersededBy: OTHER,
    });
  });

  it("replays a historical retention as an open delivered message until closed", () => {
    const store = open();
    send(store);
    recordHistoricalRetention(store, TECH, ID, {
      evidence: ["artifact:art/review.json"],
      nextBoundary: "2026-11-18T13:30-05:00 review",
      owner: ART.role,
      reason: "needs art",
    });
    const replayed = Store.fromEvents(clock(), store.events());
    try {
      expect(replayed.verify()).toEqual(replayed.rebuild());
      const status = messageStatus(replayed, ID);
      expect(status).toMatchObject({ evidence: ["artifact:art/review.json"], state: "delivered" });
      expect(status).not.toHaveProperty("retention");
      expect(readInbox(replayed, TECH).messages.map((message) => message.state)).toEqual([
        "delivered",
      ]);
      expect(closeMessage(replayed, TECH, ID).message.state).toBe("handled");
      expect(readInbox(replayed, TECH).messages).toEqual([]);
      expect(messageHistory(replayed).map(({ kind }) => kind)).toContain("msg.retained");
    } finally {
      replayed.close();
      store.close();
    }
  });

  it("replays a retained import as open and lets a retention reopen a closed import", () => {
    const store = open();
    for (const [id, state] of [
      [ID, "retained"],
      [OTHER, "handled"],
    ] as const) {
      store.append({
        actor: COORDINATOR,
        key: `msg.imported:${id}`,
        kind: "msg.imported",
        payload: {
          body: "Legacy",
          bodySha256: createHash("sha256").update("Legacy").digest("hex"),
          ...(state === "handled" ? { closedAt: "2026-11-18T12:30:00.000Z" } : {}),
          createdAt: "2026-11-18T12:00:00.000Z",
          from: ART.role,
          id,
          links: [],
          retention: { nextBoundary: "Review", owner: TECH.role, reason: "Legacy" },
          state,
          to: TECH.role,
        },
      });
    }
    expect(messageStatus(store, ID).state).toBe("delivered");
    expect(messageStatus(store, OTHER).closedAt).toBe("2026-11-18T12:30:00.000Z");
    recordHistoricalRetention(store, TECH, OTHER, {
      nextBoundary: "Review",
      owner: TECH.role,
      reason: "Reopened",
    });
    expect(messageStatus(store, OTHER)).toMatchObject({ closedAt: null, state: "delivered" });
    store.index.remove("messages", [OTHER]);
    store.rebuild();
    expect(messageStatus(store, OTHER)).toMatchObject({ closedAt: null, state: "delivered" });
    store.close();
  });
});

describe("inbox and peek bodies", () => {
  const SECOND = { ...TECH, nativeId: "00000000-0000-4000-8000-00000000000d" };

  it("prints every open message with its body on each read, whoever collected it", () => {
    const store = open();
    send(store);
    const bodies = (actor: typeof TECH | typeof SECOND | { nativeId: null; role: string }) =>
      readInbox(store, actor).messages.map(({ body, id }) => [id, body]);
    expect(bodies(TECH)).toEqual([[ID, "Please review.\n"]]);
    expect(bodies(TECH)).toEqual([[ID, "Please review.\n"]]);
    expect(bodies(SECOND)).toEqual([[ID, "Please review.\n"]]);
    expect(bodies({ nativeId: null, role: TECH.role })).toEqual([[ID, "Please review.\n"]]);
    closeMessage(store, TECH, ID);
    expect(readInbox(store, TECH).messages).toEqual([]);
    expect(readInbox(store, SECOND, { all: true }).messages).toEqual([
      expect.objectContaining({ body: "Please review.\n", id: ID, state: "handled" }),
    ]);
    store.close();
  });

  it("peeks at the same listing without recording anything", () => {
    const store = open();
    send(store);
    const head = store.head();
    expect(peekInbox(store, TECH.role).messages).toEqual([
      expect.objectContaining({ body: "Please review.\n", id: ID, state: "sent" }),
    ]);
    expect(store.head()).toEqual(head);
    expect(store.index.get("wake_state", [TECH.role])?.pending).toBe(1);
    const read = readInbox(store, TECH).messages;
    expect(peekInbox(store, TECH.role).messages).toEqual(read);
    store.close();
  });
});

describe("history", () => {
  it("lists message events in order without bodies, by role and time", () => {
    const store = open();
    send(store);
    sendMessage(store, TECH, { body: "Reply.\n", id: OTHER, to: ART.role });
    readInbox(store, TECH);
    closeMessage(store, TECH, ID);
    const all = messageHistory(store);
    expect(all.map((entry) => entry.kind)).toEqual([
      "msg.sent",
      "msg.sent",
      "inbox.read",
      "msg.closed",
    ]);
    expect(JSON.stringify(all)).not.toContain("Please review.");
    expect(all[0]?.detail).toMatchObject({
      from: "game-coordinator",
      id: ID,
      to: "archies-dog-walks/tech",
    });
    expect(messageHistory(store, { roles: [ART.role] }).map((entry) => entry.detail.id)).toEqual([
      OTHER,
    ]);
    expect(messageHistory(store, { since: all[2]!.at }).map((entry) => entry.kind)).toEqual([
      "inbox.read",
      "msg.closed",
    ]);
    expect(messageHistory(store, { limit: 1 })).toHaveLength(1);
  });
});
