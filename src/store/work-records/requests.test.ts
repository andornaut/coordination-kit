import { describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { appendClosedRequest, appendImportedRequest } from "../testStore.ts";
import { readRequests } from "./requests.ts";

const OWNER = { role: "request-owner", nativeId: "00000000-0000-4000-8000-0000000000a1" };
const SENDER = { role: "message-sender", nativeId: "00000000-0000-4000-8000-0000000000a2" };
const MESSAGE = "00000000-0000-4000-8000-0000000000b1";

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
});
