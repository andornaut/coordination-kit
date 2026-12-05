import { describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import { sendMessage } from "../messages/messages.ts";
import {
  closeRequest,
  importRequest,
  type RequestImport,
  requestSourceMessageId,
  verifiedRequestSourceMessage,
} from "./requests.ts";

const OWNER = { role: "request-owner", nativeId: "00000000-0000-4000-8000-0000000000a1" };
const SENDER = { role: "message-sender", nativeId: "00000000-0000-4000-8000-0000000000a2" };
const MESSAGE = "00000000-0000-4000-8000-0000000000b1";
const BODY = "Retain this request's origin.";
const CLOSE = { id: "source-request", reason: "The work item carries this forward." };

function fixture(
  options: {
    question?: string;
    reference?: string;
    recipient?: string;
    corruptDigest?: boolean;
  } = {},
) {
  const store = Store.fromEvents(TEST_CLOCK, []);
  const to = options.recipient ?? OWNER.role;
  if (options.corruptDigest === true) {
    store.append({
      actor: SENDER,
      key: `msg.sent:${MESSAGE}`,
      kind: "msg.sent",
      payload: { id: MESSAGE, from: SENDER.role, to, body: BODY, bodySha256: "0".repeat(64) },
    });
  } else {
    sendMessage(store, SENDER, { id: MESSAGE, body: BODY, intent: "queue", to });
  }
  const request: RequestImport = {
    id: CLOSE.id,
    owner: OWNER.role,
    kind: "request",
    summary: "A source-backed request",
    state: "open",
    question: options.question ?? null,
    source: { origin: "owner-attested", reference: options.reference ?? `message:${MESSAGE}` },
    work: [],
    reason: null,
    requiredOwner: null,
    updatedAt: TEST_CLOCK().toISOString(),
  };
  importRequest(store, SENDER, request);
  return store;
}

describe("request close source identity", () => {
  it("binds the exact original and body digest once without changing the imported reference", () => {
    const store = fixture();
    try {
      const original = store.eventByKey(`msg.sent:${MESSAGE}`)!;
      const imported = store.eventByKey(`request.imported:${CLOSE.id}`)!;
      const first = closeRequest(store, OWNER, CLOSE);
      const closed = store.eventByKey(`request.closed:${CLOSE.id}`)!;
      expect(first.request.source.reference).toBe(`message:${MESSAGE}`);
      expect(store.eventAt(imported.seq)).toBe(imported);
      expect(closed.payload.sourceMessage).toEqual({
        id: MESSAGE,
        originalSeq: original.seq,
        bodySha256: sha256(BODY),
      });
      expect(verifiedRequestSourceMessage(original, closed.payload.sourceMessage)).toBe(true);
      expect(closeRequest(store, OWNER, CLOSE)).toEqual({ ...first, duplicate: true });
      expect(store.eventByKey(closed.key)).toBe(closed);
    } finally {
      store.close();
    }
  });

  it.each([
    { name: "prose source", options: { reference: `see message:${MESSAGE}` } },
    { name: "message outside the owner's view", options: { recipient: "another-recipient" } },
    { name: "unverified digest", options: { corruptDigest: true } },
  ])("closes with its original protection for a $name", ({ options }) => {
    const store = fixture(options);
    try {
      expect(closeRequest(store, OWNER, CLOSE).request.closed).not.toBeNull();
      expect(store.eventByKey(`request.closed:${CLOSE.id}`)?.payload).not.toHaveProperty(
        "sourceMessage",
      );
    } finally {
      store.close();
    }
  });

  it("retains the pending question when closing with source identity", () => {
    const store = fixture({ question: "pending" });
    try {
      expect(closeRequest(store, OWNER, CLOSE).request.question).toBe("pending");
      expect(store.eventByKey(`request.closed:${CLOSE.id}`)?.payload.sourceMessage).toMatchObject({
        id: MESSAGE,
      });
    } finally {
      store.close();
    }
  });

  it("recognizes exact source references without interpreting paths or prose", () => {
    expect(requestSourceMessageId(MESSAGE)).toBe(MESSAGE);
    expect(requestSourceMessageId("msg:legacy-original")).toBe("legacy-original");
    expect(requestSourceMessageId(`message:${MESSAGE}\n`)).toBeNull();
    expect(requestSourceMessageId(`archive/${MESSAGE}.json`)).toBeNull();
  });
});
