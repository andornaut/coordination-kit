import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { Clock } from "../../core/clock.ts";
import { MEMORY, Store } from "../db.ts";
import { openQuestion } from "../decisions/questions.ts";
import { SECRET_SHAPES, secretShape } from "../secrets.ts";
import type { RunState } from "../sessions/running.ts";
import { finishWork, takeWork } from "../work-records/work.ts";
import {
  closeMessage,
  messageHistory,
  messageStatus,
  messageWithBody,
  sendMessage,
  takeMessages,
} from "./messages.ts";
import { takeAll } from "./testMessages.ts";

const COORDINATOR = {
  conversation: "00000000-0000-4000-8000-00000000000a",
  address: "game-coordinator",
};
const TECH = {
  conversation: "00000000-0000-4000-8000-00000000000b",
  address: "archies-dog-walks/tech",
};
const ART = {
  conversation: "00000000-0000-4000-8000-00000000000c",
  address: "archies-dog-walks/art",
};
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
    to: TECH.address,
  });
}

describe("sendMessage", () => {
  it("commits the message with its body hash and links, sent", () => {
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
      sendMessage(store, COORDINATOR, { body: "Please review.\n", id: ID, to: ART.address }),
    ).toThrow("id-conflict");
    expect(() =>
      sendMessage(store, ART, {
        body: "Please review.\n",
        id: ID,
        links: [{ kind: "work", ref: "ck-0017" }],
        to: TECH.address,
      }),
    ).toThrow("id-conflict");
  });

  it("refuses invalid IDs, roles, links, empty and oversized bodies", () => {
    const store = open();
    expect(() =>
      sendMessage(store, COORDINATOR, { body: "x", id: "bad id", to: TECH.address }),
    ).toThrow("id-invalid");
    expect(() => sendMessage(store, COORDINATOR, { body: "x", id: ID, to: "Bad Role" })).toThrow(
      "address-invalid",
    );
    expect(() => sendMessage(store, COORDINATOR, { body: "", id: ID, to: TECH.address })).toThrow(
      "empty-body",
    );
    expect(() =>
      sendMessage(store, COORDINATOR, {
        body: "x".repeat(1024 * 1024 + 1),
        id: ID,
        to: TECH.address,
      }),
    ).toThrow("body-too-large");
    expect(() =>
      sendMessage(store, COORDINATOR, {
        body: "x",
        id: ID,
        links: [{ kind: "Work", ref: "x" }],
        to: TECH.address,
      }),
    ).toThrow("link-invalid");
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
      expect(() => send(store, ID, `Here: ${sample}\n`), name).toThrow("body-secret");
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
      payload: {
        count: 2,
        harness: "codex",
        address: TECH.address,
        session: "tech",
        wake: "fixture",
      },
    });
    expect(store.index.get("wake_state", [TECH.address, "tech"])).toMatchObject({
      outstanding: "fixture",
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
    expect(store.index.get("wake_state", [TECH.address, "tech"])).toBeUndefined();
  });

  it("offers a role's message to its lead, else to the longest-joined session known to run", () => {
    const store = open();
    send(store);
    const as = (session: string) => ({ ...TECH, session });
    const offer = (session: string, states: [string, RunState][], take = false) =>
      takeMessages(
        store,
        as(session),
        { running: new Map(states), sessions: () => ["tech", "tech-2", "tech-3"] },
        !take,
      ).messages.map(({ id }) => id);
    expect(
      offer("tech-2", [
        ["tech", true],
        ["tech-2", true],
      ]),
    ).toEqual([]);
    // A Codex session whose state is unknown counts as running.
    expect(
      offer("tech-3", [
        ["tech", false],
        ["tech-2", null],
        ["tech-3", true],
      ]),
    ).toEqual([]);
    // One only assumed to run is passed over for one known to run; with none, the lead keeps it.
    const assumed: [string, RunState][] = [
      ["tech", "assumed"],
      ["tech-2", "assumed"],
    ];
    expect(offer("tech-3", [...assumed, ["tech-3", true]])).toEqual([ID]);
    expect(offer("tech-2", [...assumed, ["tech-3", false]])).toEqual([]);
    expect(
      offer(
        "tech-2",
        [
          ["tech", false],
          ["tech-2", true],
        ],
        true,
      ),
    ).toEqual([ID]);
    // A session that may still run keeps what it took, also one only assumed to run.
    expect(
      offer("tech", [
        ["tech", true],
        ["tech-2", "assumed"],
      ]),
    ).toEqual([]);
    const other = takeMessages(store, as("tech"), {
      running: new Map([["tech", true]]),
      sessions: () => ["tech", "tech-2"],
    }).others;
    expect(other.map(({ id, takenBy }) => [id, takenBy])).toEqual([[ID, "tech-2"]]);
    expect(other[0]).not.toHaveProperty("body");
    // The holder joined after the states were read, so it may run; once it left, it does not.
    const left = {
      running: new Map([
        ["tech", true],
        ["tech-2", true],
      ]),
      sessions: () => ["tech"],
    };
    expect(takeMessages(store, as("tech"), left).messages.map(({ id }) => id)).toEqual([ID]);
    expect(messageStatus(store, ID).takenBy).toBe("tech");
    store.close();
  });

  it("offers a message to one session only to it", () => {
    const store = open();
    const address = { running: new Map([["tech", true]]), sessions: () => ["tech", "tech-2"] };
    sendMessage(store, COORDINATOR, { body: "You.", id: ID, session: "tech-2", to: TECH.address });
    const take = (session: string) =>
      takeMessages(store, { ...TECH, session }, address).messages.map(({ id }) => id);
    expect(take("tech")).toEqual([]);
    expect(take("tech-2")).toEqual([ID]);
    expect(messageStatus(store, ID)).toMatchObject({ session: "tech-2", state: "taken" });
    store.close();
  });

  it("closes, returns or passes on what a session that left had", () => {
    const store = open();
    sendMessage(store, COORDINATOR, { body: "You.", id: ID, session: "tech-2", to: TECH.address });
    send(store, OTHER);
    takeAll(store, TECH, "tech-2");
    openQuestion(store, { ...TECH, session: "tech-2" } as typeof TECH, {
      id: "q-left",
      text: "?",
    });
    const claim = (session: string) =>
      store.append({
        actor: COORDINATOR,
        key: `wake.claimed:${session}`,
        kind: "wake.claimed",
        payload: { count: 1, harness: "codex", address: TECH.address, session, wake: session },
      });
    claim("tech");
    claim("tech-2");
    store.append({
      actor: TECH,
      key: "session.left:fixture",
      kind: "session.left",
      payload: { lead: "tech", address: TECH.address, session: "tech-2" },
    });
    expect(messageStatus(store, ID).state).toBe("closed");
    expect(messageStatus(store, OTHER)).toMatchObject({ state: "sent", takenBy: null });
    expect(store.index.get("questions", ["q-left"])?.session).toBe("tech");
    // The wake to the session that left is settled; another session's stays outstanding.
    expect(store.index.get("wake_state", [TECH.address, "tech-2"])).toBeUndefined();
    expect(store.index.get("wake_state", [TECH.address, "tech"])).toMatchObject({
      outstanding: "tech",
    });
    store.close();
  });

  it("lets any session of the role close its messages, taken or not", () => {
    const store = open();
    send(store);
    expect(() => closeMessage(store, COORDINATOR, ID)).toThrow("recipient-mismatch");
    expect(() => closeMessage(store, ART, ID)).toThrow("recipient-mismatch");
    expect(() => closeMessage(store, TECH, OTHER)).toThrow(`message-unknown: ${OTHER}`);
    expect(closeMessage(store, TECH, ID)).toMatchObject({
      duplicate: false,
      message: { state: "closed", takenAt: null },
    });
    const head = store.head();
    expect(closeMessage(store, TECH, ID).duplicate).toBe(true);
    expect(store.head()).toEqual(head);
  });

  it("refuses a close whose key is already used", () => {
    const store = open();
    send(store);
    store.append({ actor: TECH, key: `msg.closed:${ID}`, kind: "test.other", payload: {} });
    expect(() => closeMessage(store, TECH, ID)).toThrow("message-close-conflict");
    expect(messageStatus(store, ID).state).toBe("sent");
  });

  it("keeps the newest events of a history within the limit, in order", () => {
    const store = open();
    const ids = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000020${n}`);
    for (const id of ids) {
      send(store, id);
    }
    const all = messageHistory(store);
    expect(all.omitted).toBe(0);
    expect(all.events.map(({ detail }) => detail.id)).toEqual(ids);
    const newest = messageHistory(store, { limit: 3 });
    expect(newest.omitted).toBe(1);
    expect(newest.events.map(({ detail }) => detail.id)).toEqual(ids.slice(1));
    for (let n = 100; n < 150; n += 1) {
      send(store, `00000000-0000-4000-8000-000000000${n}`);
    }
    expect(messageHistory(store)).toMatchObject({ events: { length: 50 }, omitted: 4 });
    store.close();
  });
});

describe("a message to an item", () => {
  it("is for the running session that has the item, whoever took it before, and else for the role", () => {
    const store = open();
    const ref = { id: "adw-0001", repository: "archies-dog-walks" };
    const sessions = ["lead", "second", "third"];
    const members = {
      running: new Map<string, RunState>([
        ["lead", true],
        ["second", true],
        ["third", false],
      ]),
      sessions: () => sessions,
    };
    /** The sessions that a read gives the message. */
    const readers = () =>
      sessions.filter(
        (session) => takeMessages(store, { ...TECH, session }, members, true).messages.length > 0,
      );
    const give = (session: string, holder: string | null) =>
      takeWork(store, TECH, {
        holder,
        owner: TECH.address,
        parent: null,
        ref,
        session: { conversation: TECH.conversation, harness: "claude", name: session },
      });
    const item = `${ref.repository}:${ref.id}`;
    sendMessage(store, COORDINATOR, { body: "Leave out maps.", id: ID, item, to: TECH.address });
    expect(readers()).toEqual(["lead"]);
    takeMessages(store, { ...TECH, session: "lead" }, members);
    give("second", null);
    expect(readers()).toEqual(["second"]);
    // It does not wait unseen for a session that does not run.
    give("third", "second");
    expect(readers()).toEqual(["lead"]);
    members.running.set("third", true);
    expect(readers()).toEqual(["third"]);
    finishWork(store, TECH, { owner: TECH.address, ref });
    expect(readers()).toEqual(["lead"]);
    store.close();
  });
});
