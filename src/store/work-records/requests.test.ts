import { describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import { sendMessage } from "../messages/messages.ts";
import { appendClosedRequest, appendImportedRequest } from "../testStore.ts";
import { readRequests, requestSourceMessageId, verifiedRequestSourceMessage } from "./requests.ts";

const OWNER = { role: "request-owner", nativeId: "00000000-0000-4000-8000-0000000000a1" };
const SENDER = { role: "message-sender", nativeId: "00000000-0000-4000-8000-0000000000a2" };
const MESSAGE = "00000000-0000-4000-8000-0000000000b1";
const BODY = "Retain this request's origin.";

describe("historical requests", () => {
  it("replays an imported request and its owner's close", () => {
    const store = Store.fromEvents(TEST_CLOCK, []);
    try {
      appendImportedRequest(store, SENDER, {
        id: "source-request",
        kind: "request",
        owner: OWNER.role,
        question: null,
        reason: null,
        requiredOwner: null,
        source: { origin: "owner-attested", reference: `message:${MESSAGE}` },
        state: "open",
        summary: "A source-backed request",
        updatedAt: TEST_CLOCK().toISOString(),
        work: [],
      });
      expect(readRequests(store.index)).toMatchObject([{ closed: null, id: "source-request" }]);
      appendClosedRequest(store, OWNER, { id: "source-request", reason: "Carried forward." });
      expect(readRequests(store.index)[0]!.closed).toMatchObject({
        reason: "Carried forward.",
        work: null,
      });
    } finally {
      store.close();
    }
  });

  it("verifies a source identity only against the intact original and its body digest", () => {
    const store = Store.fromEvents(TEST_CLOCK, []);
    try {
      sendMessage(store, SENDER, { body: BODY, id: MESSAGE, intent: "queue", to: OWNER.role });
      const original = store.eventByKey(`msg.sent:${MESSAGE}`)!;
      const proof = { bodySha256: sha256(BODY), id: MESSAGE, originalSeq: original.seq };
      expect(verifiedRequestSourceMessage(original, proof)).toBe(true);
      expect(verifiedRequestSourceMessage(original, { ...proof, bodySha256: "0".repeat(64) })).toBe(
        false,
      );
      expect(verifiedRequestSourceMessage(undefined, proof)).toBe(false);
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
