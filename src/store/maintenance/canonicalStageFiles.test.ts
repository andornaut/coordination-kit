import { describe, expect, it } from "vitest";

import { planCanonicalStageFiles } from "./canonicalStageFiles.ts";

const former = "game-coordinator";
const canonical = "games-workspace";
const appId = "archie";
const tech = "archie/tech";
const slot = 1_800_000_000;
const result = { status: "delivered", reason: null, detail: "Original outcome." } as const;
const oldHash = "a".repeat(64);
const newHash = "b".repeat(64);

function fixture() {
  const config = {
    schema: 1,
    timezone: "UTC",
    wakeMinutes: [30],
    apps: { archie: { name: "Archie", path: "../archie", roles: [tech] } },
    kits: {},
    sharedRoles: [former],
    appStateDir: "games",
    appStateRoot: "var",
    permissions: { obsolete: true },
  };
  const registry = {
    schema: 1,
    revision: 7,
    updatedAt: "2026-01-01T00:00:00Z",
    harness: "codex",
    host: { nativeProjectId: "fixture-project", root: "." },
    roles: {
      [former]: {
        publicName: canonical,
        conversations: {
          codex: "00000000-0000-4000-8000-000000000001",
          claude: "00000000-0000-4000-8000-000000000002",
        },
        ownership: "active",
        worktree: ".",
      },
      [tech]: {
        conversations: { claude: "00000000-0000-4000-8000-000000000003", codex: null },
        ownership: "active",
        worktree: "../archie",
      },
    },
    operations: { archie: { busOwner: former } },
    transfers: [
      {
        marker: "keep-transfer",
        from: "codex",
        to: "claude",
        phase: "source-held",
        roles: [former, tech],
        checkpoint: "var/handoffs/game-coordinator/current.md",
      },
    ],
  } as const;
  const route = { schema: 2, host: appId, state: "active", targets: [tech] };
  const host = {
    appId,
    deliveryConfig: {
      schema: 1,
      reports: { recipient: former, scheduledTicks: true, workerParents: [] },
    },
  };
  const proof = { old: { hash: oldHash, result }, new: { hash: newHash, result } };
  const inline = { schema: 1, appId, kind: "review-deliver", slot, ...result };
  return {
    config,
    registry,
    route,
    host,
    verifiedEvents: new Map([[appId, new Map([[slot, proof]])]]),
    formerReceipts: new Map([
      [
        appId,
        new Map([
          [
            slot,
            {
              schema: 2,
              game: appId,
              kind: "review-deliver",
              slot,
              briefHash: oldHash,
            },
          ],
        ]),
      ],
    ]),
    currentReceipts: new Map([[appId, new Map([[slot, inline]])]]),
  };
}

describe("planCanonicalStageFiles", () => {
  it("stages canonical workspace artifacts and preserves binding and transfer identities", () => {
    const input = fixture();
    const original = structuredClone(input);
    const plan = planCanonicalStageFiles(input);
    expect(plan.config).toEqual({
      schema: 1,
      timezone: "UTC",
      wakeMinutes: [30],
      apps: input.config.apps,
      kits: {},
      sharedRoles: [canonical],
      appStateRoot: "var",
    });
    const binding = { ...input.registry.roles[former] };
    Reflect.deleteProperty(binding, "publicName");
    expect(plan.registry).toEqual({
      ...input.registry,
      revision: 8,
      roles: { [canonical]: binding, [tech]: input.registry.roles[tech] },
      operations: { archie: { busOwner: canonical } },
      transfers: [
        {
          ...input.registry.transfers[0],
          roles: [canonical, tech],
          checkpoint: "var/handoffs/games-workspace/current.md",
        },
      ],
    });
    expect(plan.route).toEqual({ ...input.route, schema: 3, recipient: canonical });
    expect(plan.receipts.get(appId)?.get(slot)).toEqual({
      schema: 2,
      appId,
      kind: "review-deliver",
      slot,
      briefHash: newHash,
    });
    expect(input).toEqual(original);
  });

  it("refuses unsupported configuration, invalid bindings and revision overflow", () => {
    const input = fixture();
    expect(() =>
      planCanonicalStageFiles({ ...input, config: { ...input.config, appStateDir: "other" } }),
    ).toThrow("conversion-app-state-directory-unsupported");
    expect(() =>
      planCanonicalStageFiles({ ...input, config: { ...input.config, games: {} } }),
    ).toThrow("/games: unknown key");
    expect(() =>
      planCanonicalStageFiles({
        ...input,
        registry: { ...input.registry, operations: { archie: { busOwner: "unbound" } } },
      }),
    ).toThrow("is not a registered role");
    expect(() =>
      planCanonicalStageFiles({
        ...input,
        registry: { ...input.registry, revision: Number.MAX_SAFE_INTEGER },
      }),
    ).toThrow("conversion-registry-revision-overflow");
  });

  it("refuses role collisions and a route whose host reports were not qualified", () => {
    const input = fixture();
    expect(() =>
      planCanonicalStageFiles({
        ...input,
        config: { ...input.config, sharedRoles: [former, canonical] },
      }),
    ).toThrow("conversion-role-collision");
    expect(() =>
      planCanonicalStageFiles({ ...input, host: { ...input.host, appId: "chibi" } }),
    ).toThrow("conversion-review-route-invalid");
  });

  it("rejects receipt collisions, missing proof and unknown app directories", () => {
    const input = fixture();
    const receipts = input.currentReceipts.get(appId)!;
    const receipt = receipts.get(slot)!;
    expect(() =>
      planCanonicalStageFiles({
        ...input,
        currentReceipts: new Map([
          [appId, new Map([[slot, { ...receipt, detail: "Different." }]])],
        ]),
      }),
    ).toThrow("conversion-review-receipt-collision");
    expect(() => planCanonicalStageFiles({ ...input, verifiedEvents: new Map() })).toThrow(
      "conversion-review-reference-unverified",
    );
    expect(() =>
      planCanonicalStageFiles({ ...input, currentReceipts: new Map([["chibi", receipts]]) }),
    ).toThrow("conversion-review-receipt-app-unconfigured");
  });
});
