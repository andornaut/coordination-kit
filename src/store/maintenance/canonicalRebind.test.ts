import { describe, expect, it } from "vitest";

import { activeBytes } from "../../core/configuration/checkoutBinding.ts";
import { canonicalJson, sha256 } from "../eventCodec.ts";
import type { CutoverReceipt } from "../files/authority.ts";
import { planCanonicalRebind } from "./canonicalRebind.ts";

const oldAuthority: CutoverReceipt = {
  head: { hash: "a".repeat(64), seq: 6 },
  id: "00000000-0000-4000-8000-000000000007",
  legacyPath: "/sample/state/coordination.db",
  phase: "active",
  proof: "b".repeat(64),
  root: "/sample/previous",
  schema: 1,
};
const identity = {
  authoritySha256: "a".repeat(64),
  checkout: "1:1",
  external: "1:2",
  git: "1:3",
  journal: "1:4",
  pointerSha256: "b".repeat(64),
  runtime: "1:5",
  sourceFenceSha256: "c".repeat(64),
};

function inputs() {
  const prepared = Buffer.from(
    canonicalJson({
      from: oldAuthority.root,
      identity,
      phase: "prepared",
      schema: 1,
      stateRoot: "/sample/state",
      to: "/sample/current",
    }),
  );
  return {
    next: {
      authority: { ...oldAuthority, head: { hash: "b".repeat(64), seq: 6 } },
      configSha256: "d".repeat(64),
      identity: { ...identity, authoritySha256: "e".repeat(64), journal: "1:6" },
      registrySha256: "f".repeat(64),
      routeSha256: "0".repeat(64),
    },
    prior: {
      active: activeBytes(sha256(prepared)),
      authority: oldAuthority,
      identity,
      prepared,
    },
  };
}

describe("detached canonical checkout binding", () => {
  it("rebinds measured files and keeps the source move as exact provenance", () => {
    const { next, prior } = inputs();
    const result = planCanonicalRebind(prior, next);
    expect(result.active).toEqual(activeBytes(sha256(result.prepared)));
    expect(JSON.parse(result.prepared.toString())).toMatchObject({
      from: oldAuthority.root,
      identity: next.identity,
      previousBindingSha256: sha256(prior.prepared),
      to: "/sample/current",
    });
  });

  it("rejects a different checkout and an invalid predecessor link", () => {
    const { next, prior } = inputs();
    expect(() =>
      planCanonicalRebind(prior, { ...next, identity: { ...next.identity, checkout: "2:1" } }),
    ).toThrow("conversion-rebind-location");
    expect(() => planCanonicalRebind({ ...prior, active: Buffer.alloc(0) }, next)).toThrow(
      "conversion-rebind-predecessor",
    );
  });
});
