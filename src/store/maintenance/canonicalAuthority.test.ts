import { describe, expect, it } from "vitest";

import type { CutoverReceipt } from "../files/authority.ts";
import { planCanonicalAuthority } from "./canonicalAuthority.ts";

const predecessor: CutoverReceipt = {
  head: { hash: "a".repeat(64), seq: 5 },
  id: "00000000-0000-4000-8000-000000000003",
  legacyPath: "/detached/state/coordination.db",
  phase: "active",
  proof: "b".repeat(64),
  root: "/detached/old-checkout",
  schema: 1,
};
const selection = {
  digest: "c".repeat(64),
  head: { hash: "d".repeat(64), seq: 12 },
  id: "00000000-0000-4000-8000-000000000004",
};

describe("detached canonical authority", () => {
  it("maps the import anchor and preserves the original checkout binding", () => {
    const hash = "e".repeat(64);
    const hashMap = new Map([[predecessor.head.hash, hash]]);
    const result = planCanonicalAuthority(predecessor, { hashMap, selection });
    expect(result.marker).toEqual({
      ...predecessor,
      head: { hash, seq: 5 },
      proof: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(result.marker.proof).not.toBe(predecessor.proof);
    expect(result.witness).toEqual({ ...result.marker, phase: "prepared" });
  });

  it("rejects a conversion that does not bind the existing import event", () => {
    expect(() => planCanonicalAuthority(predecessor, { hashMap: new Map(), selection })).toThrow(
      "conversion-authority-anchor-missing",
    );
  });
});
