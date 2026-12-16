import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { reviewBriefKey } from "../src/review/resultReceipt.ts";
import { Store } from "../src/store/db.ts";
import { convertCanonicalHistory } from "../src/store/maintenance/canonicalConversion.ts";
import { derivedId } from "../src/store/messages/notices.ts";
import { DELIVERY_KIT_ACTOR } from "../src/store/sessions/identity.ts";
import {
  parsePortableScope,
  readReceiptSlots,
  reviewEventMap,
  stagingDestination,
} from "./stage-canonical.ts";

function temporary(): string {
  return mkdtempSync(join(tmpdir(), "stage-canonical-test-"));
}

describe("detached stage input", () => {
  it("requires a fresh sibling outside source trees and Git", () => {
    const root = temporary();
    const source = join(root, "source");
    mkdirSync(source);
    expect(stagingDestination(join(root, "output"), [source])).toBe(join(root, "output"));
    expect(() => stagingDestination(source, [source])).toThrow("stage-destination-not-fresh");
    symlinkSync(source, join(root, "alias"));
    expect(() => stagingDestination(join(root, "alias", "output"), [source])).toThrow(
      "stage-destination-not-fresh",
    );
    mkdirSync(join(root, ".git"));
    expect(() => stagingDestination(join(root, "output"), [source])).toThrow(
      "stage-destination-in-git",
    );
  });

  it("loads only canonical numeric receipt filenames and rejects an alias", () => {
    const root = temporary();
    expect(readReceiptSlots(join(root, "absent"))).toEqual(new Map());
    writeFileSync(join(root, "42.json"), '{"slot":42}');
    writeFileSync(join(root, "delivery.lock"), "held");
    expect(readReceiptSlots(root)).toEqual(new Map([[42, { slot: 42 }]]));
    symlinkSync(join(root, "42.json"), join(root, "43.json"));
    expect(() => readReceiptSlots(root)).toThrow("stage-source-file-invalid");
    writeFileSync(join(root, "042.json"), "{}");
    expect(() => readReceiptSlots(root)).toThrow("stage-receipt-slot-invalid");
  });

  it("requires explicit, nonoverlapping portable repository scope", () => {
    const scope = [
      { repository: "games-workspace", previous: "game-coordinator" },
      { repository: "archie" },
    ];
    expect(parsePortableScope(scope)).toEqual(scope);
    expect(() => parsePortableScope([...scope, { repository: "game-coordinator" }])).toThrow(
      "stage-portable-scope-overlap",
    );
    expect(() => parsePortableScope([{ repository: "archie", tasks: true }])).toThrow(
      "stage-portable-task-scope-invalid",
    );
  });

  it("binds receipt proofs to selected review identity, slot, result and converted hash", () => {
    const app = "archie";
    const slot = 42;
    const result = { detail: "Captured outcome.", reason: null, status: "delivered" };
    const store = Store.fromEvents(() => new Date("2026-01-01T00:00:00Z"), []);
    try {
      const first = store.append({
        actor: DELIVERY_KIT_ACTOR,
        key: reviewBriefKey(app, slot),
        kind: "review.brief",
        payload: { game: app, messageId: derivedId("review-brief", app, slot), result, slot },
      }).event;
      const events = store.events();
      const converted = convertCanonicalHistory({
        previous: undefined,
        tail: { events, records: [] },
      });
      const next = converted.entries[0]!.event;
      expect(reviewEventMap(events, converted)).toEqual(
        new Map([
          [
            app,
            new Map([
              [
                slot,
                {
                  old: { hash: first.hash, result },
                  new: { hash: next.hash, result },
                },
              ],
            ]),
          ],
        ]),
      );
      expect(reviewEventMap(events, { ...converted, hashes: new Map() })).toEqual(new Map());
    } finally {
      store.close();
    }
  });
});
