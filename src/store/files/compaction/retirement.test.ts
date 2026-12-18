import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { TEST_CLOCK } from "../../../core/testFixtures.ts";
import { Store } from "../../db.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import type { StoreError } from "../../types.ts";
import {
  fenceFileJournal,
  openFileJournal,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournalHead,
} from "../journal.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";
import {
  activeSelection,
  type FileCheckpointQualifier,
  generation,
  journalFor,
  readFileCheckpointSource,
  selectedFileCheckpoint,
  sourceHead,
} from "./generationSource.ts";
import { applyFileHistoryPrune } from "./historyPrune.ts";

const ACTOR = { nativeId: "00000000-0000-4000-8000-000000000001", role: "tester" };
const CLOSED_PATH = "roles/tester/messages/originals/closed.json";
const OPEN_PATH = "roles/tester/messages/originals/open.json";
const DISPOSITION = "roles/tester/messages/disposition.json";
const UNKNOWN = "roles/tester/unknown.json";
const BODY = "Message to retire in the synthetic journal.";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "coordination-history-retirement-"));
  const root = join(directory, "source");
  const journal = openFileJournal(root);
  const store = Store.openFileProjection(TEST_CLOCK, root, {
    journal,
    records: (_index, _previousSeq, events) =>
      events.flatMap((event) => {
        if (event.kind !== "msg.sent") {
          return [];
        }
        const { actor, at, hash, key, kind, payload, prevHash, seq } = event;
        const data = { actor: { ...actor }, at, hash, key, kind, payload, prevHash, seq };
        return event.payload.id === "closed"
          ? [
              { data, path: CLOSED_PATH },
              { data: { ...data, payload: { id: "closed" } }, path: DISPOSITION },
            ]
          : [{ data, path: OPEN_PATH }];
      }),
  });
  const { event: anchor } = store.append({
    actor: ACTOR,
    key: "anchor",
    kind: "fixture.anchor",
    payload: {},
  });
  for (const id of ["closed", "open"]) {
    store.append({
      actor: ACTOR,
      key: `msg.sent:${id}`,
      kind: "msg.sent",
      payload: {
        body: BODY,
        bodySha256: sha256(BODY),
        createdAt: anchor.at,
        from: ACTOR.role,
        id,
        intent: "queue",
        links: [],
        to: ACTOR.role,
        worker: null,
      },
    });
  }
  store.append({
    actor: ACTOR,
    key: "msg.closed:closed",
    kind: "msg.closed",
    payload: { id: "closed", state: "handled" },
  });
  const head = store.head();
  store.close();
  mkdirSync(join(root, "roles", "tester"), { recursive: true });
  writeFileSync(join(root, UNKNOWN), "unrelated file\n");
  const qualify: FileCheckpointQualifier = ({ previous, tail }) =>
    prepareGenerationResetCheckpoint(
      tail.events,
      { head, messageIds: new Set(["closed"]), registryRevision: 1, wakeEventSequences: new Set() },
      anchor,
      previous,
    );
  return { head, journal, qualify, root };
}

const CUSTODY = "1".repeat(64);
const OPTIONS = { checkBudget: () => {}, custody: CUSTODY, registryRevision: 1 };
const INTENT = "history-prune-intent.json";
const RESERVATION = "compaction-reservation.json";

/** The live tail's path and baseline. */
function tailOf(root: string) {
  return journalFor(root, generation(root, activeSelection(root)));
}

/** Qualify closed history at whatever head the prune reserved. */
const liveQualifier: FileCheckpointQualifier = (source) =>
  prepareGenerationResetCheckpoint(
    source.tail.events,
    {
      head: sourceHead(source),
      messageIds: source.previous === undefined ? new Set(["closed"]) : new Set(),
      registryRevision: 1,
      wakeEventSequences: new Set(),
    },
    source.events[0],
    source.previous,
  );

/** Refuse inside the fence, as an interruption would, and keep the intent and reservation. */
function interruptBeforeFence(root: string, qualify: FileCheckpointQualifier) {
  const unlink = fs.unlinkSync;
  const fault = vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
    if (String(path).endsWith(INTENT) || String(path).endsWith(RESERVATION)) {
      throw new Error("process killed");
    }
    return unlink(path);
  });
  syncBuiltinESMExports();
  let checks = 0;
  try {
    expect(() =>
      applyFileHistoryPrune(root, qualify, {
        ...OPTIONS,
        checkBudget: () => {
          checks += 1;
          if (checks === 2) {
            throw new Error("interrupted before stage");
          }
        },
      }),
    ).toThrow("interrupted before stage");
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
  const intent = JSON.parse(readFileSync(join(root, "journal", INTENT), "utf8")) as {
    plan: { baseHead: { hash: string; seq: number }; retirementFiles: number; selectionId: string };
  };
  expect(readFileJournalReservation(root)?.id).toBe(intent.plan.selectionId);
  expect(readFileJournalFence(root)).toBeUndefined();
  return intent.plan;
}

it("prunes in one pass, checks the peak budget and keeps only a compact no-copy receipt", () => {
  const { head, journal, qualify, root } = fixture();
  const directory = join(root, "journal");
  const before = readdirSync(directory).sort();
  const budgets: number[] = [];
  expect(() =>
    applyFileHistoryPrune(root, qualify, {
      ...OPTIONS,
      checkBudget: (bytes) => {
        budgets.push(bytes);
        throw new Error("budget refused");
      },
    }),
  ).toThrow("budget refused");
  expect(readdirSync(directory).sort()).toEqual(before);
  expect(readFileJournalFence(root)).toBeUndefined();
  expect(readFileJournalReservation(root)).toBeUndefined();

  const receipt = applyFileHistoryPrune(root, qualify, OPTIONS);
  const { plan } = receipt;
  expect(budgets).toEqual([expect.any(Number)]);
  expect(plan.stagingBytes).toBeGreaterThan(plan.checkpointBytes);
  expect(plan.baseHead).toEqual(head);
  expect(receipt).toMatchObject({ alreadyAbsent: 0, removed: plan.retirementFiles });
  expect(receipt.selection.id).toBe(plan.selectionId);
  expect(existsSync(join(root, CLOSED_PATH))).toBe(false);
  expect(existsSync(join(root, OPEN_PATH))).toBe(true);
  const receiptPath = join(directory, `history-prune-receipt-${plan.digest}.json`);
  expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toEqual(receipt);
  expect(readdirSync(directory)).not.toContain(INTENT);
  expect(readdirSync(directory)).not.toContain(`history-retirement-${plan.selectionId}.json`);
  expect(() => journal.events()).toThrow("journal-corrupt");
});

it("holds writers off while it plans and lets them write to the selected tail after", () => {
  const { journal, root } = fixture();
  const writer = Store.openFileProjection(TEST_CLOCK, root, { journal, records: () => [] });
  const refused: string[] = [];
  const racingQualifier: FileCheckpointQualifier = (source) => {
    try {
      writer.append({ actor: ACTOR, key: "during-plan", kind: "fixture.append", payload: {} });
    } catch (error) {
      refused.push((error as StoreError).code);
    }
    return liveQualifier(source);
  };
  let result: ReturnType<typeof applyFileHistoryPrune> | undefined;
  try {
    result = applyFileHistoryPrune(root, racingQualifier, OPTIONS);
  } finally {
    writer.close();
  }
  expect(refused).toEqual(["compaction-reserved"]);
  expect(existsSync(join(root, CLOSED_PATH))).toBe(false);
  const next = Store.openFileProjection(TEST_CLOCK, root, {
    ...selectedFileCheckpoint(root)!,
    records: () => [],
  });
  try {
    const { event } = next.append({
      actor: ACTOR,
      key: "after-prune",
      kind: "fixture.append",
      payload: {},
    });
    expect(event.seq).toBe(result!.selection.head.seq + 1);
  } finally {
    next.close();
  }
});

it("retires an exact fenced projection and preserves direct evidence and altered copies", () => {
  const { journal, root } = fixture();
  const original = journal.events().find(({ key }) => key === "msg.sent:open")!;
  const unreferenced = "roles/tester/work/sample/open.json";
  const referenced = "roles/tester/work/sample/referenced.json";
  const enriched = "roles/tester/work/sample/enriched.json";
  const disposition = `roles/tester/messages/dispositions/open/${original.seq}.json`;
  const append = Store.openFileProjection(TEST_CLOCK, root, {
    journal,
    records: (_index, _previous, events) =>
      events.map((event) => ({ data: { ...event, actor: { ...event.actor } }, path: referenced })),
  });
  try {
    append.append({
      actor: ACTOR,
      key: "synthetic-projection-reference",
      kind: "fixture.evidence",
      payload: { ref: referenced },
    });
  } finally {
    append.close();
  }
  // Simulate exact old sidecars left behind by a completed legacy history prune.
  applyFileHistoryPrune(root, liveQualifier, OPTIONS);
  writeFileSync(join(root, unreferenced), canonicalJson(original));
  writeFileSync(join(root, enriched), canonicalJson({ ...original, annotation: "unique" }));
  mkdirSync(join(root, "roles/tester/messages/dispositions/open"), { recursive: true });
  writeFileSync(
    join(root, disposition),
    canonicalJson({
      ...original,
      payload: { from: "tester", id: "open", state: "sent", to: "tester" },
    }),
  );
  const result = applyFileHistoryPrune(root, liveQualifier, {
    ...OPTIONS,
    measureStorage: true,
    retireProjections: true,
  });
  expect(result.plan.storage?.reclaimableBytes).toBeGreaterThan(0);
  expect(result.removed).toBe(result.plan.retirementFiles);
  expect(existsSync(join(root, unreferenced))).toBe(false);
  expect(existsSync(join(root, disposition))).toBe(false);
  expect(existsSync(join(root, referenced))).toBe(true);
  expect(existsSync(join(root, enriched))).toBe(true);
  expect(readFileJournalFence(root)).toBeDefined();
  expect(readFileCheckpointSource(root).events.find(({ key }) => key === original.key)).toEqual(
    original,
  );
});

it("releases its reservation, intent and stage after a refusal before the fence", () => {
  const { journal, root } = fixture();
  const directory = join(root, "journal");
  const before = readdirSync(directory).sort();
  let checks = 0;
  expect(() =>
    applyFileHistoryPrune(root, liveQualifier, {
      ...OPTIONS,
      checkBudget: () => {
        checks += 1;
        if (checks === 2) {
          throw new Error("refused inside the fence");
        }
      },
    }),
  ).toThrow("refused inside the fence");
  expect(readdirSync(directory).sort()).toEqual(before);
  expect(readFileJournalReservation(root)).toBeUndefined();
  expect(readFileJournalFence(root)).toBeUndefined();
  const writer = Store.openFileProjection(TEST_CLOCK, root, { journal, records: () => [] });
  const { event } = writer.append({
    actor: ACTOR,
    key: "accepted-after-refusal",
    kind: "fixture.append",
    payload: {},
  });
  writer.close();
  expect(existsSync(join(root, CLOSED_PATH))).toBe(true);
  expect(applyFileHistoryPrune(root, liveQualifier, OPTIONS).selection.head).toEqual({
    hash: event.hash,
    seq: event.seq,
  });
  expect(existsSync(join(root, CLOSED_PATH))).toBe(false);
});

it("resumes an interrupted run from its intent and drops a reservation that has none", () => {
  const { journal, root } = fixture();
  const plan = interruptBeforeFence(root, liveQualifier);
  const writer = Store.openFileProjection(TEST_CLOCK, root, { journal, records: () => [] });
  try {
    expect(() =>
      writer.append({ actor: ACTOR, key: "while-held", kind: "fixture.append", payload: {} }),
    ).toThrow("compaction-reserved");
  } finally {
    writer.close();
  }
  const resumed = applyFileHistoryPrune(root, liveQualifier, OPTIONS);
  expect(resumed.selection).toMatchObject({ head: plan.baseHead, id: plan.selectionId });
  expect(resumed.removed).toBe(plan.retirementFiles);
  expect(existsSync(join(root, CLOSED_PATH))).toBe(false);

  // A reservation without an intent, such as one an earlier release left, is released first.
  const tail = tailOf(root);
  const stale = reserveFileJournalHead(
    tail.path,
    {
      id: "00000000-0000-4000-8000-000000000217",
      registryRevision: 1,
    },
    tail.baseline,
  );
  const next = applyFileHistoryPrune(root, liveQualifier, OPTIONS);
  expect(next.selection.id).not.toBe(stale.id);
  expect(readFileJournalReservation(tail.path)).toBeUndefined();
});

it("drops an interrupted unfenced intent whose custody changed and plans again", () => {
  const { root } = fixture();
  const directory = join(root, "journal");
  const plan = interruptBeforeFence(root, liveQualifier);
  const { checkpoint } = liveQualifier(readFileCheckpointSource(root));
  const basename = `checkpoint-${plan.selectionId}.json`;
  const staged = join(directory, basename);
  const orphan = join(directory, `.${basename}.42.0123456789ab.tmp`);
  writeFileSync(staged, `${canonicalJson(checkpoint)}\n`);
  writeFileSync(orphan, "partial durable write");
  const result = applyFileHistoryPrune(root, liveQualifier, {
    ...OPTIONS,
    custody: "2".repeat(64),
  });
  expect(result.selection.id).not.toBe(plan.selectionId);
  expect(result.plan.custody).toBe("2".repeat(64));
  for (const path of [staged, orphan, join(directory, INTENT)]) {
    expect(existsSync(path)).toBe(false);
  }
  expect(existsSync(join(root, CLOSED_PATH))).toBe(false);
});

it("retires an authenticated companion from a previously pruned tail after late closure", () => {
  const { qualify, root } = fixture();
  const { selection: prior } = applyFileHistoryPrune(root, qualify, OPTIONS);
  expect(existsSync(join(root, OPEN_PATH))).toBe(true);
  const writer = Store.openFileProjection(TEST_CLOCK, root, {
    ...selectedFileCheckpoint(root)!,
    records: () => [],
  });
  writer.append({
    actor: ACTOR,
    key: "msg.closed:open",
    kind: "msg.closed",
    payload: { id: "open", state: "handled" },
  });
  writer.close();
  const secondQualifier: FileCheckpointQualifier = (source) =>
    prepareGenerationResetCheckpoint(
      source.tail.events,
      {
        head: sourceHead(source),
        messageIds: new Set(["open"]),
        registryRevision: 1,
        wakeEventSequences: new Set(),
      },
      source.events[0],
      source.previous,
    );
  const second = applyFileHistoryPrune(root, secondQualifier, OPTIONS);
  expect(second.removed).toBe(second.plan.retirementFiles);
  expect(existsSync(join(root, OPEN_PATH))).toBe(false);
  expect(readFileJournalFence(root)).toBeDefined();
  expect(readFileJournalFence(join(root, "journal", `tail-${prior.id}`))).toBeDefined();
  expect(sourceHead(readFileCheckpointSource(root))).toEqual(second.selection.head);
  expect(existsSync(join(root, DISPOSITION))).toBe(true);
});

it("resumes the exact selected intent after a fresh write and partial retirement", () => {
  const { qualify, root } = fixture();
  const directory = join(root, "journal");
  const plan = interruptBeforeFence(root, qualify);
  const { checkpoint, receipt } = qualify(readFileCheckpointSource(root));
  const selection = { ...receipt, id: plan.selectionId };
  fenceFileJournal(
    root,
    selection,
    () =>
      writeFileSync(
        join(directory, `checkpoint-${selection.id}.json`),
        `${canonicalJson(checkpoint)}\n`,
      ),
    () =>
      writeFileSync(
        join(directory, "active-checkpoint.json"),
        `${canonicalJson({ ...selection, schema: 2 })}\n`,
      ),
    readFileJournalReservation(root),
  );
  const writer = Store.openFileProjection(TEST_CLOCK, root, {
    ...selectedFileCheckpoint(root)!,
    records: () => [],
  });
  const { event } = writer.append({
    actor: ACTOR,
    key: "fresh-write",
    kind: "fixture.append",
    payload: {},
  });
  writer.close();
  const intent = JSON.parse(readFileSync(join(directory, INTENT), "utf8")) as {
    plan: { retirementDigest: string };
  };
  writeFileSync(
    join(directory, `history-retirement-${selection.id}.json`),
    `${canonicalJson({ manifestDigest: intent.plan.retirementDigest, schema: 1, selection })}\n`,
  );
  unlinkSync(join(root, CLOSED_PATH));
  const finished = applyFileHistoryPrune(root, qualify, {
    ...OPTIONS,
    assertCustody: () => {
      throw new Error("must not recheck moved external cursor after selection");
    },
    custody: "2".repeat(64),
  });
  expect(finished).toMatchObject({
    alreadyAbsent: 1,
    removed: plan.retirementFiles - 1,
    selection,
  });
  expect(sourceHead(readFileCheckpointSource(root))).toEqual({ hash: event.hash, seq: event.seq });
});
