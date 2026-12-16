import { describe, expect, it } from "vitest";

import type { WorkspaceConfig } from "../../core/configuration/layout.ts";
import {
  convertReviewRoute,
  mergeReviewReceipts,
  type VerifiedReviewEventMap,
} from "./canonicalReview.ts";

const appId = "archie";
const owner = "game-coordinator";
const tech = "archie/tech";
const config: WorkspaceConfig = {
  apps: { archie: { name: "Archie", path: "../archie", roles: [tech] } },
  kits: {},
  schema: 1,
  sharedRoles: [owner],
  timezone: "UTC",
  wakeMinutes: [],
};
const registered = new Set([owner, tech]);
const host = {
  appId,
  deliveryConfig: {
    schema: 1,
    reports: { recipient: owner, scheduledTicks: true, workerParents: [] },
  },
};
const route = { host: appId, schema: 2, state: "active", targets: [tech] };

describe("convertReviewRoute", () => {
  it("uses only qualified host reports and maps the exact registered role when requested", () => {
    expect(convertReviewRoute(config, registered, host, route)).toEqual({
      ...route,
      schema: 3,
      recipient: owner,
    });
    expect(convertReviewRoute(config, registered, host, route, owner)).toEqual({
      ...route,
      schema: 3,
      recipient: "games-workspace",
    });
    expect(route.schema).toBe(2);
  });

  it("preserves held state and ordered target identities across a role rename", () => {
    const deliveryConfig = {
      ...host.deliveryConfig,
      reports: { ...host.deliveryConfig.reports, recipient: tech },
    };
    expect(
      convertReviewRoute(
        config,
        registered,
        { appId, deliveryConfig },
        {
          ...route,
          state: "held",
          targets: [owner, tech],
        },
        owner,
      ),
    ).toEqual({
      ...route,
      state: "held",
      schema: 3,
      recipient: tech,
      targets: ["games-workspace", tech],
    });
  });

  it("refuses an unqualified host or recipient, retired route extras, and role collisions", () => {
    expect(() =>
      convertReviewRoute(config, registered, { ...host, appId: "chibi" }, route),
    ).toThrow("conversion-review-route-invalid");
    expect(() => convertReviewRoute(config, new Set([tech]), host, route)).toThrow(
      "conversion-review-recipient-unqualified",
    );
    expect(() =>
      convertReviewRoute(config, registered, host, { ...route, recipient: owner }),
    ).toThrow("conversion-review-route-invalid");
    expect(() =>
      convertReviewRoute(config, new Set([...registered, "games-workspace"]), host, route, owner),
    ).toThrow("conversion-review-role-collision");
    expect(() =>
      convertReviewRoute(config, registered, host, { ...route, targets: [owner] }, owner),
    ).toThrow("conversion-review-recipient-is-target");
  });
});

const slot = 1_800_000_000;
const kind = "review-deliver";
const oldHash = "a".repeat(64);
const newHash = "b".repeat(64);
const result = {
  detail: "Stored exactly\n  with whitespace.",
  reason: null,
  status: "delivered",
} as const;
const oldReference = { briefHash: oldHash, game: appId, kind, schema: 2, slot };
const newReference = { briefHash: newHash, appId, kind, schema: 2, slot };
const inline = { ...result, appId, kind, schema: 1, slot };
const proof = { old: { hash: oldHash, result }, new: { hash: newHash, result } };
const proofs: VerifiedReviewEventMap = new Map([[appId, new Map([[slot, proof]])]]);
const at = (receipt: unknown) => new Map([[slot, receipt]]);
const empty = new Map();

describe("mergeReviewReceipts", () => {
  it.each([
    ["delivered", null],
    ["deferred", "recipient-busy"],
    ["skipped", "held"],
  ])("preserves inline %s results and their exact detail", (status, reason) => {
    const { appId: game, ...receipt } = { ...inline, status, reason };
    expect(mergeReviewReceipts(appId, at({ ...receipt, game }), empty, empty)).toEqual(
      at({ ...receipt, appId }),
    );
  });

  it("verifies both locations and prefers a reference after exact outcome comparison", () => {
    expect(mergeReviewReceipts(appId, at(oldReference), at(inline), proofs)).toEqual(
      at(newReference),
    );
    const { appId: game, ...legacyInline } = inline;
    expect(
      mergeReviewReceipts(appId, at({ ...legacyInline, game }), at(newReference), proofs),
    ).toEqual(at(newReference));
    expect(mergeReviewReceipts(appId, at(oldReference), at(newReference), proofs)).toEqual(
      at(newReference),
    );
    expect(oldReference.briefHash).toBe(oldHash);
  });

  it("rejects missing, wrong-app, wrong-slot and mismatching brief evidence", () => {
    for (const evidence of [
      empty,
      new Map([["chibi", proofs.get(appId)!]]),
      new Map([[appId, new Map([[slot + 1, proof]])]]),
      new Map([
        [
          appId,
          new Map([
            [slot, { ...proof, new: { ...proof.new, result: { ...result, detail: "different" } } }],
          ]),
        ],
      ]),
    ]) {
      expect(() => mergeReviewReceipts(appId, at(oldReference), empty, evidence)).toThrow(
        "conversion-review-reference-unverified",
      );
    }
    expect(() =>
      mergeReviewReceipts(
        appId,
        at({ ...oldReference, briefHash: "c".repeat(64) }),
        at(inline),
        proofs,
      ),
    ).toThrow("conversion-review-reference-unverified");
  });

  it.each([{ detail: `${result.detail} ` }, { status: "deferred" }, { reason: "held" }])(
    "refuses different effective outcomes (%j)",
    (change) => {
      expect(() =>
        mergeReviewReceipts(appId, at(oldReference), at({ ...inline, ...change }), proofs),
      ).toThrow("conversion-review-receipt-collision");
    },
  );

  it("rejects a mismatched identity, a mismatched slot, and a mixed identity record", () => {
    expect(() =>
      mergeReviewReceipts(appId, at({ ...oldReference, game: "chibi" }), empty, proofs),
    ).toThrow("conversion-review-receipt-app-mismatch");
    expect(() =>
      mergeReviewReceipts(appId, at({ ...inline, slot: slot + 1 }), empty, proofs),
    ).toThrow("conversion-review-receipt-invalid");
    expect(() => mergeReviewReceipts(appId, at({ ...oldReference, appId }), empty, proofs)).toThrow(
      "conversion-review-receipt-invalid",
    );
  });
});
