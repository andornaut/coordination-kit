import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { unavailableCollected } from "../adapters/codex/collect.ts";
import { gameLayout } from "../core/configuration/layout.ts";
import { stateRootConfigPath } from "../core/configuration/stateRoot.ts";
import { projectConfig, stateRootFixture, TEST_CONTEXT } from "../core/testFixtures.ts";
import { readRegistry } from "../registry/store.ts";
import { Store } from "../store/db.ts";
import type { DeliveryAdmission } from "../store/deliveryAuthority.ts";
import { normalizeLinks } from "../store/eventCodec.ts";
import { busEventId, CURSOR_FILE, ingestEvents, LOG_FILE } from "../store/ingest.ts";
import { messageRow } from "../store/messages/messages.ts";
import { derivedId } from "../store/messages/notices.ts";
import { identityLookup } from "../store/roleIdentity.ts";
import { nativeContext } from "../store/selectedNative.ts";
import { fakeCodex, GAME, storeFixture, TECH_CODEX } from "../store/testStore.ts";
import { deliverReview } from "./deliver.ts";
import { reviewBriefKey, reviewResultsDir } from "./resultReceipt.ts";
import { showBrief } from "./storeBrief.ts";

const STORED = "game-coordinator";
const PUBLIC = "app-coordinator";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SLOT = Date.parse("2026-11-18T15:30:00Z") / 1000;

function selectedDelivery() {
  const { base, layout } = storeFixture((roles) => {
    roles[STORED] = {
      conversations: { codex: TECH_CODEX },
      harness: "codex",
      ownership: "active",
      worktree: ".",
    };
    for (const [role, record] of Object.entries(roles)) {
      if (role !== STORED) {
        record.phase = "held";
      }
    }
  });
  const game = gameLayout(layout, GAME);
  const root = stateRootFixture(layout);
  const registry = readRegistry(layout);
  const identity = identityLookup(layout, registry, STORED, PUBLIC);
  const path = join(base, "selected-store");
  mkdirSync(path);
  mkdirSync(game.busDir, { recursive: true });
  writeFileSync(layout.registryFile, "not an ordinary registry");
  writeFileSync(
    game.configFile,
    JSON.stringify({
      ...projectConfig("Archie"),
      reports: {
        project: "Archie",
        recipient: PUBLIC,
        scheduledTicks: true,
        workerParents: [STORED],
      },
    }),
  );
  writeFileSync(
    layout.routeFile,
    JSON.stringify({ host: GAME, schema: 2, state: "active", targets: [`${GAME}/tech`] }),
  );
  const codex = fakeCodex(TECH_CODEX);
  const pin = {
    buildSha256: "1".repeat(64),
    consumer: "coordinationKit" as const,
    directory: base,
    epoch: "00000000-0000-4000-8000-000000000111",
    openSha256: "2".repeat(64),
  };
  const native = nativeContext(pin, {
    connect: async () => codex.client,
    current: () => ({
      caller: null,
      custody: "held",
      epoch: pin.epoch,
      openSha256: pin.openSha256,
      recipient: { conversation: TECH_CODEX, harness: "codex", role: PUBLIC },
      schema: 1,
      stateRoot: root,
      unknowns: [],
    }),
  });
  const collect = vi.fn(async (request: Parameters<typeof unavailableCollected>[1]) =>
    unavailableCollected("collector_unavailable", request),
  );

  function open(writable = true) {
    const store = Store.open(TEST_CONTEXT.clock, path);
    const admission: DeliveryAdmission = {
      assertSnapshot() {},
      identity,
      layout,
      native,
      readRegistry: () => registry,
      store,
      writable,
    };
    return { ...TEST_CONTEXT, admission, collect, layout };
  }

  return { codex, collect, game, layout, root, log: join(game.busDir, LOG_FILE), open };
}

function runnerLine(type: string, kind: string, work: readonly string[] | null = null): string {
  return `${JSON.stringify({
    at: "2026-11-18T15:00:00Z",
    detail: null,
    game: GAME,
    id: busEventId(GAME, type, SHA),
    key: SHA,
    kind,
    schema: 1,
    sha: SHA,
    status: "ok",
    type,
    work,
  })}\n`;
}

it("resumes selected ingest across restart and derives one COMPLETE at the stored address", async () => {
  const { codex, game, layout, log, open } = selectedDelivery();
  writeFileSync(
    log,
    runnerLine("gate_passed", "gate") + runnerLine("push", "push") + runnerLine("ci_success", "ci"),
  );
  const first = open();
  try {
    expect(await ingestEvents(first, game)).toMatchObject({ completed: 0, delivered: 3 });
    expect(first.admission.store.index.rows("bus_events")).toHaveLength(3);
  } finally {
    first.admission.store.close();
  }

  appendFileSync(log, runnerLine("deploy_success", "deploy", ["ck-0157"]));
  const second = open();
  try {
    const { store } = second.admission;
    expect(await ingestEvents(second, game)).toMatchObject({ completed: 1, delivered: 1 });
    const complete = messageRow(store, derivedId("complete", GAME, SHA));
    expect(complete).toMatchObject({ from_role: "delivery-kit", to_role: STORED });
    expect(JSON.parse(String(complete?.links))).toEqual(
      normalizeLinks([
        { kind: "commit", ref: SHA },
        ...["gate_passed", "push", "ci_success", "deploy_success"].map((type) => ({
          kind: "event" as const,
          ref: busEventId(GAME, type, SHA),
        })),
        { kind: "work", ref: "ck-0157" },
      ]),
    );
    expect(store.events()).toContainEqual(
      expect.objectContaining({
        kind: "wake.claimed",
        payload: expect.objectContaining({
          conversation: TECH_CODEX,
          role: STORED,
          noticeRole: PUBLIC,
          textFormat: "action-address-v1",
        }),
      }),
    );
    expect(codex.adds()).toHaveLength(1);
    const head = store.head();
    const cursor = readFileSync(join(game.busDir, CURSOR_FILE));
    expect(await ingestEvents(second, game)).toMatchObject({ completed: 0, delivered: 0 });
    expect(store.head()).toEqual(head);
    expect(readFileSync(join(game.busDir, CURSOR_FILE))).toEqual(cursor);
    expect(Store.readLayout(TEST_CONTEXT, layout)).toBeNull();
  } finally {
    second.admission.store.close();
  }
});

it("verifies the exact review slot receipt against the selected journal after restart", async () => {
  const { collect, game, layout, open } = selectedDelivery();
  const first = open();
  const receipt = join(reviewResultsDir(layout, game), `${SLOT}.json`);
  let result;
  let saved: Buffer;
  try {
    result = await deliverReview(first, layout, game, SLOT);
    expect(result).toMatchObject({ status: "delivered" });
    expect(collect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ recipients: [TECH_CODEX] }),
    );
    saved = readFileSync(receipt);
    expect(JSON.parse(saved.toString())).toMatchObject({
      briefHash: first.admission.store.eventByKey(reviewBriefKey(GAME, SLOT))?.hash,
      schema: 2,
    });
    expect(showBrief(first, layout, { game: GAME, slot: SLOT }).recipient).toBe(STORED);
  } finally {
    first.admission.store.close();
  }

  const retry = open();
  try {
    const head = retry.admission.store.head();
    writeFileSync(layout.routeFile, "route deliberately unavailable for retry");
    expect(await deliverReview(retry, layout, game, SLOT)).toEqual(result);
    expect(readFileSync(receipt)).toEqual(saved);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(retry.admission.store.head()).toEqual(head);
    writeFileSync(
      receipt,
      JSON.stringify({ ...JSON.parse(saved.toString()), briefHash: "1".repeat(64) }),
    );
    await expect(deliverReview(retry, layout, game, SLOT)).rejects.toThrow(
      "reference could not be verified",
    );
    expect(retry.admission.store.head()).toEqual(head);
    expect(Store.readLayout(TEST_CONTEXT, layout)).toBeNull();
  } finally {
    retry.admission.store.close();
  }
});

it("refuses read-only and stale admissions before publishing journal or sidecar changes", async () => {
  const { game, layout, log, open } = selectedDelivery();
  writeFileSync(log, runnerLine("gate_passed", "gate"));
  const context = open(false);
  try {
    await expect(ingestEvents(context, game)).rejects.toThrow("cutover-command-unsupported");
    await expect(deliverReview(context, layout, game, SLOT)).rejects.toThrow(
      "cutover-command-unsupported",
    );
    const stale = {
      ...context,
      admission: {
        ...context.admission,
        writable: true,
        assertSnapshot() {
          throw new Error("stale test admission");
        },
      },
    };
    await expect(ingestEvents(stale, game)).rejects.toThrow("stale test admission");
    expect(context.admission.store.events()).toEqual([]);
    expect(existsSync(join(game.busDir, CURSOR_FILE))).toBe(false);
    expect(existsSync(reviewResultsDir(layout, game))).toBe(false);
  } finally {
    context.admission.store.close();
  }
});

it("excludes an admitted worktree from the external receipt root", async () => {
  const { game, layout, open, root } = selectedDelivery();
  const context = open();
  const registry = context.admission.readRegistry();
  const worktree = join(root, "registered-checkout");
  mkdirSync(worktree);
  writeFileSync(stateRootConfigPath(layout), JSON.stringify({ schema: 2, stateRoot: worktree }));
  const selected = {
    ...context,
    admission: {
      ...context.admission,
      readRegistry: () => ({
        ...registry,
        roles: {
          ...registry.roles,
          [STORED]: { ...registry.roles[STORED]!, worktree },
        },
      }),
    },
  };
  try {
    await expect(deliverReview(selected, layout, game, SLOT)).rejects.toThrow(
      "state-root-excluded",
    );
    expect(context.admission.store.events()).toEqual([]);
    expect(existsSync(join(worktree, "review-deliver"))).toBe(false);
  } finally {
    context.admission.store.close();
  }
});
