import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { Clock } from "../../core/clock.ts";
import { MEMORY, Store } from "../db.ts";
import { openQuestion, recordQuestionAnswer } from "../decisions/questions.ts";
import { SECRET_SHAPES, secretShape } from "../secrets.ts";
import { takeAs } from "../work-records/testWork.ts";
import { finishWork } from "../work-records/work.ts";
import {
  closeMessage,
  messageStatus,
  messageWithBody,
  returnSessionMessage,
  sendMessage,
  takeInbox,
  transferMessage,
} from "./messages.ts";
import { takeAll } from "./testInbox.ts";

const COORDINATOR = {
  conversation: "00000000-0000-4000-8000-00000000000a",
  crew: "game-coordinator",
};
const TECH = {
  conversation: "00000000-0000-4000-8000-00000000000b",
  crew: "archies-dog-walks/tech",
};
const ART = { conversation: "00000000-0000-4000-8000-00000000000c", crew: "archies-dog-walks/art" };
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
    to: TECH.crew,
  });
}

it("transfers a taken message to live work with addressed acceptance", () => {
  const store = open();
  const recipient = { conversation: null, crew: TECH.crew };
  const owner = { conversation: null, crew: ART.crew };
  const ref = { id: "adw-0020", repository: "archies-dog-walks" };
  const authority = { registeredCrews: new Set([TECH.crew, ART.crew]), workOwner: () => ART.crew };
  const target = {
    evidence: ["evidence:review"],
    kind: "work" as const,
    ref: "archies-dog-walks:adw-0020",
  };
  sendMessage(
    store,
    { conversation: null, crew: COORDINATOR.crew },
    {
      body: "Please review.",
      id: ID,
      to: TECH.crew,
    },
  );
  expect(() => transferMessage(store, recipient, authority, ID, target)).toThrow(
    "message-not-taken",
  );
  takeAll(store, recipient);
  expect(messageStatus(store, ID).state).toBe("taken");
  takeAs(store, owner, { owner: ART.crew, parent: null, ref });
  takeAll(store, recipient);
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
    to: TECH.crew,
  });
  const question = "q-before-transfer";
  openQuestion(store, recipient, { id: question, message: ID, title: "Inspect?" });
  const accepted = { ...target, acceptance: OTHER };
  expect(() => transferMessage(store, recipient, authority, ID, accepted)).toThrow(
    "message-transfer-acceptance-required",
  );
  takeAll(store, recipient);
  const head = store.head().seq;
  expect(transferMessage(store, recipient, authority, ID, accepted)).toMatchObject({
    duplicate: false,
    message: {
      state: "closed",
      transfer: { acceptance: OTHER, kind: "work", owner: ART.crew, ref: target.ref },
    },
  });
  expect(store.head().seq).toBe(head + 1);
  expect(transferMessage(store, recipient, authority, ID, accepted).duplicate).toBe(true);
  expect(transferMessage(store, recipient, authority, ID, accepted).message.state).toBe("closed");
  expect(() => transferMessage(store, recipient, authority, ID, target)).toThrow("already-closed");
  const reopened = Store.fromEvents(clock(), store.events());
  try {
    expect(transferMessage(reopened, recipient, authority, ID, accepted).duplicate).toBe(true);
    recordQuestionAnswer("fixture", reopened, recipient, question, { text: "Inspect only." });
    expect(() => closeMessage(reopened, recipient, ID, { question })).toThrow("already-closed");
    expect(() => closeMessage(reopened, owner, ID, { question })).toThrow("not-recipient");
    expect(messageStatus(reopened, ID).transfer?.owner).toBe(ART.crew);
  } finally {
    reopened.close();
  }
  finishWork(store, ART, { owner: ART.crew, ref });
  expect(transferMessage(store, recipient, authority, ID, accepted).duplicate).toBe(true);
  store.close();
});

it("transfers to live work whoever started it, and refuses finished work", () => {
  const store = open();
  try {
    const operator = { conversation: null, crew: "coordination-kit/operator" };
    const authority = { registeredCrews: new Set([TECH.crew]), workOwner: () => TECH.crew };
    const starters = [
      ["adw-0030", operator],
      ["adw-0031", ART],
    ] as const;
    for (const [n, [work, starter]] of starters.entries()) {
      const id = `00000000-0000-4000-8000-00000000011${n}`;
      sendMessage(store, COORDINATOR, { body: "Track this.", id, to: TECH.crew });
      takeAll(store, TECH);
      const ref = { id: work, repository: "archies-dog-walks" };
      const target = {
        evidence: ["evidence:tracked"],
        kind: "work" as const,
        ref: `archies-dog-walks:${work}`,
      };
      takeAs(store, starter, { owner: TECH.crew, parent: null, ref });
      expect(transferMessage(store, TECH, authority, id, target).message).toMatchObject({
        state: "closed",
        transfer: { kind: "work", owner: TECH.crew, ref: target.ref },
      });
    }
    const ref = { id: "adw-0032", repository: "archies-dog-walks" };
    sendMessage(store, COORDINATOR, { body: "Too late.", id: OTHER, to: TECH.crew });
    takeAll(store, TECH);
    takeAs(store, operator, { owner: TECH.crew, parent: null, ref });
    finishWork(store, operator, { owner: TECH.crew, ref });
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

it("transfers a taken declared message to a live declared successor", () => {
  const store = open();
  try {
    const sender = { conversation: null, crew: COORDINATOR.crew };
    sendMessage(store, sender, { body: "Hello", id: ID, to: TECH.crew });
    sendMessage(store, sender, {
      body: "Follow-up",
      id: OTHER,
      links: [{ kind: "reply", ref: ID }],
      to: TECH.crew,
    });
    takeAll(store, TECH);
    const authority = { registeredCrews: new Set([TECH.crew]), workOwner: () => TECH.crew };
    expect(
      transferMessage(store, TECH, authority, ID, {
        evidence: ["evidence:follow-up"],
        kind: "message",
        ref: OTHER,
      }),
    ).toMatchObject({
      duplicate: false,
      message: { senderVerification: "declared", state: "closed", supersededBy: OTHER },
    });
  } finally {
    store.close();
  }
});

it("allows routine closure while a linked question remains pending", () => {
  const store = open();
  try {
    send(store);
    takeAll(store, TECH);
    openQuestion(store, TECH, { id: "q-pending", message: ID, title: "Which follow-up?" });
    expect(closeMessage(store, TECH, ID).message.state).toBe("closed");
    expect(store.index.get("questions", ["q-pending"])?.state).toBe("pending");
  } finally {
    store.close();
  }
});

it("transfers to an exact pending question without changing the decision", () => {
  const store = open();
  try {
    const recipient = { conversation: null, crew: TECH.crew };
    send(store);
    takeAll(store, recipient);
    const question = "q-transfer-pending";
    openQuestion(store, recipient, { id: question, title: "Which policy applies?" });
    const authority = { registeredCrews: new Set([TECH.crew]), workOwner: () => TECH.crew };
    expect(
      transferMessage(store, recipient, authority, ID, {
        evidence: ["evidence:pending-question"],
        kind: "question",
        ref: question,
      }).message,
    ).toMatchObject({ state: "closed", transfer: { ref: question } });
    expect(store.index.get("questions", [question])?.state).toBe("pending");
  } finally {
    store.close();
  }
});

describe("sendMessage", () => {
  it("commits the message with its body hash and links, sent and wake-pending", () => {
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
    });
    expect(message).not.toHaveProperty("body");
    expect(messageWithBody(store, ID).body).toBe("Please review.\n");
    expect(messageStatus(store, ID)).not.toHaveProperty("body");
    expect(store.index.get("wake_state", [TECH.crew])?.pending).toBe(1);
    expect(store.events().map((event) => event.key)).toEqual([`msg.sent:${ID}`]);
  });

  it("returns the first message for the same sender and recipient, and refuses other reuse", () => {
    const store = open();
    send(store);
    expect(send(store).duplicate).toBe(true);
    // The first write wins: a retry with a different body returns the stored message.
    const retried = send(store, ID, "Changed.\n");
    expect(retried).toMatchObject({ duplicate: true, message: { id: ID } });
    expect(messageWithBody(store, ID).body).toBe("Please review.\n");
    expect(store.events()).toHaveLength(1);
    expect(() =>
      sendMessage(store, COORDINATOR, { body: "Please review.\n", id: ID, to: ART.crew }),
    ).toThrow("id-conflict");
    expect(() =>
      sendMessage(store, ART, {
        body: "Please review.\n",
        id: ID,
        links: [{ kind: "work", ref: "ck-0017" }],
        to: TECH.crew,
      }),
    ).toThrow("id-conflict");
  });

  it("refuses invalid IDs, crews, links, empty and oversized bodies", () => {
    const store = open();
    expect(() =>
      sendMessage(store, COORDINATOR, { body: "x", id: "bad id", to: TECH.crew }),
    ).toThrow("invalid-id");
    expect(() => sendMessage(store, COORDINATOR, { body: "x", id: ID, to: "Bad Crew" })).toThrow(
      "invalid-crew",
    );
    expect(() => sendMessage(store, COORDINATOR, { body: "", id: ID, to: TECH.crew })).toThrow(
      "empty-body",
    );
    expect(() =>
      sendMessage(store, COORDINATOR, {
        body: "x".repeat(1024 * 1024 + 1),
        id: ID,
        to: TECH.crew,
      }),
    ).toThrow("body-too-large");
    expect(() =>
      sendMessage(store, COORDINATOR, {
        body: "x",
        id: ID,
        links: [{ kind: "Work", ref: "x" }],
        to: TECH.crew,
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
  it("takes once on the session's own read, lists it again, and clears the wake to it", () => {
    const store = open();
    send(store);
    send(store, OTHER, "Second.\n");
    store.append({
      actor: COORDINATOR,
      key: "wake.claimed:fixture",
      kind: "wake.claimed",
      payload: { count: 2, harness: "codex", crew: TECH.crew, session: "tech", wake: "fixture" },
    });
    const first = takeAll(store, TECH, "tech");
    expect(first.messages.map((message) => [message.id, message.state, message.body])).toEqual([
      [ID, "taken", "Please review.\n"],
      [OTHER, "taken", "Second.\n"],
    ]);
    expect(first.messages[0]).toMatchObject({ takenBy: "tech" });
    const events = store.events().length;
    expect(takeAll(store, TECH, "tech")).toEqual(first);
    expect(store.events()).toHaveLength(events);
    expect(store.index.get("wake_state", [TECH.crew])).toMatchObject({
      outstanding: null,
      pending: 0,
    });
  });

  it("offers a crew's message to its lead, else to the longest-joined session that runs", () => {
    const store = open();
    send(store);
    const crew = (running: [string, boolean | null][]) => ({
      running: new Map(running),
      sessions: ["tech", "tech-2", "tech-3"],
    });
    const as = (session: string) => ({ ...TECH, session });
    const ids = (session: string, running: [string, boolean | null][]) =>
      takeInbox(store, as(session), crew(running)).messages.map(({ id }) => id);
    expect(
      ids("tech-2", [
        ["tech", true],
        ["tech-2", true],
      ]),
    ).toEqual([]);
    expect(
      ids("tech-3", [
        ["tech", false],
        ["tech-2", null],
        ["tech-3", true],
      ]),
    ).toEqual([]);
    expect(
      ids("tech-2", [
        ["tech", false],
        ["tech-2", true],
      ]),
    ).toEqual([ID]);
    // A session that runs keeps what it took; one that stopped lets the next take it.
    expect(
      ids("tech", [
        ["tech", true],
        ["tech-2", true],
      ]),
    ).toEqual([]);
    const other = takeInbox(
      store,
      as("tech"),
      crew([
        ["tech", true],
        ["tech-2", true],
      ]),
    ).others;
    expect(other.map(({ id, takenBy }) => [id, takenBy])).toEqual([[ID, "tech-2"]]);
    expect(other[0]).not.toHaveProperty("body");
    // A holder the caller's snapshot lacks may run, so it keeps what it took.
    const snapshot = { running: new Map([["tech", true]]), sessions: ["tech"] };
    expect(takeInbox(store, as("tech"), snapshot).messages).toEqual([]);
    expect(
      ids("tech", [
        ["tech", true],
        ["tech-2", false],
      ]),
    ).toEqual([ID]);
    expect(messageStatus(store, ID).takenBy).toBe("tech");
    store.close();
  });

  it("offers a message to one session only to it, and a broadcast to each recipient once", () => {
    const store = open();
    const crew = { running: new Map([["tech", true]]), sessions: ["tech", "tech-2"] };
    sendMessage(store, COORDINATOR, { body: "You.", id: ID, session: "tech-2", to: TECH.crew });
    sendMessage(store, COORDINATOR, {
      body: "All.",
      broadcast: ["tech", "tech-2"],
      id: OTHER,
      to: TECH.crew,
    });
    const take = (session: string) =>
      takeInbox(store, { ...TECH, session }, crew).messages.map(({ id }) => id);
    expect(take("tech")).toEqual([OTHER]);
    expect(take("tech")).toEqual([]);
    expect(messageStatus(store, OTHER)).toMatchObject({ broadcast: true, state: "sent" });
    expect(take("tech-2")).toEqual([ID, OTHER]);
    expect(messageStatus(store, OTHER).state).toBe("closed");
    expect(messageStatus(store, ID)).toMatchObject({ session: "tech-2", state: "taken" });
    store.close();
  });

  it("closes, returns or passes on what a session that left had", () => {
    const store = open();
    sendMessage(store, COORDINATOR, { body: "You.", id: ID, session: "tech-2", to: TECH.crew });
    send(store, OTHER);
    takeAll(store, TECH, "tech-2");
    openQuestion(store, { ...TECH, session: "tech-2" } as typeof TECH, {
      id: "q-left",
      title: "?",
    });
    store.append({
      actor: TECH,
      key: "session.left:fixture",
      kind: "session.left",
      payload: { lead: "tech", crew: TECH.crew, session: "tech-2" },
    });
    expect(messageStatus(store, ID).state).toBe("closed");
    expect(messageStatus(store, OTHER)).toMatchObject({ state: "sent", takenBy: null });
    expect(store.index.get("questions", ["q-left"])?.session).toBe("tech");
    expect(store.index.get("wake_state", [TECH.crew])?.pending).toBe(1);
    store.close();
  });

  it("returns a session's newest message to it alone to sent once per conversation change", () => {
    const store = open();
    const NEWEST = "00000000-0000-4000-8000-000000000103";
    for (const id of [ID, NEWEST]) {
      sendMessage(store, COORDINATOR, { body: "Start.", id, session: "tech-2", to: TECH.crew });
    }
    send(store, OTHER);
    takeAll(store, TECH, "tech-2");
    for (const id of [ID, NEWEST]) {
      closeMessage(store, TECH, id, { evidence: ["commit:abc123"] });
    }
    const returns = () => store.events({ kinds: ["msg.returned"] }).length;
    returnSessionMessage(store, "tech-2", "00000000-0000-4000-8000-0000000000c1");
    returnSessionMessage(store, "tech-2", "00000000-0000-4000-8000-0000000000c1");
    expect(returns()).toBe(1);
    expect(messageStatus(store, NEWEST)).toMatchObject({ state: "sent", takenBy: null });
    expect(store.index.get("messages", [NEWEST])).toMatchObject({
      closed_at: null,
      evidence: "[]",
    });
    expect(messageStatus(store, ID).state).toBe("closed");
    expect(messageStatus(store, OTHER).state).toBe("taken");
    expect(store.index.get("wake_state", [TECH.crew])?.pending).toBe(1);
    // The returned message closes again.
    closeMessage(store, TECH, NEWEST, { evidence: ["commit:abc124"] });
    expect(messageStatus(store, NEWEST).state).toBe("closed");
    // A later change returns it again; a session with no message of its own records nothing.
    returnSessionMessage(store, "tech-2", "00000000-0000-4000-8000-0000000000c2");
    returnSessionMessage(store, "tech", "00000000-0000-4000-8000-0000000000c3");
    expect(returns()).toBe(2);
    store.close();
  });

  it("lets any session of the crew close its messages, taken or not", () => {
    const store = open();
    send(store);
    expect(() => closeMessage(store, COORDINATOR, ID)).toThrow("not-recipient");
    expect(() => closeMessage(store, ART, ID)).toThrow("not-recipient");
    expect(() => closeMessage(store, TECH, OTHER)).toThrow("missing");
    const closed = closeMessage(store, TECH, ID, {
      evidence: ["commit:abc123", "commit:abc123"],
      work: "ck-0017",
    });
    expect(closed).toMatchObject({
      duplicate: false,
      message: { evidence: ["commit:abc123"], state: "closed", takenAt: null, work: "ck-0017" },
    });
    const head = store.head();
    expect(
      closeMessage(store, TECH, ID, { evidence: ["commit:abc123"], work: "ck-0017" }).duplicate,
    ).toBe(true);
    expect(store.head()).toEqual(head);
    expect(() => closeMessage(store, TECH, ID, { work: "ck-0018" })).toThrow("already-closed");
  });

  it("refuses a close whose key is already used", () => {
    const store = open();
    send(store);
    const { seq } = store.head();
    store.append({ actor: TECH, key: `msg.closed:${ID}:${seq}`, kind: "test.other", payload: {} });
    expect(() => closeMessage(store, TECH, ID)).toThrow("message-close-conflict");
    expect(messageStatus(store, ID).state).toBe("sent");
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
      state: "closed",
      supersededBy: OTHER,
    });
  });
});
