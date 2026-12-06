import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { TEST_CLOCK } from "../../../core/testFixtures.ts";
import { Store } from "../../db.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import {
  fenceFileJournal,
  openFileJournal,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournal,
} from "../journal.ts";
import {
  prepareFileHistoryReset,
  retireFileHistoryPaths,
  selectFileHistoryReset,
  verifyFileHistoryRetirement,
} from "./generation.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";
import {
  type FileCheckpointQualifier,
  readFileCheckpointSource,
  selectedFileCheckpoint,
  sourceHead,
} from "./generationSource.ts";
import { applyFileHistoryPrune, planFileHistoryPrune } from "./historyPrune.ts";

const ACTOR = { nativeId: "00000000-0000-4000-8000-000000000001", role: "tester" };
const CLOSED_PATH = "roles/tester/messages/originals/closed.json";
const OPEN_PATH = "roles/tester/messages/originals/open.json";
const DISPOSITION = "roles/tester/messages/disposition.json";
const UNKNOWN = "roles/tester/unknown.json";
const BODY = "Message to retire in the synthetic journal.";

function fixture(copy = true) {
  const directory = mkdtempSync(join(tmpdir(), "coordination-history-retirement-"));
  const root = join(directory, "source");
  const restored = join(directory, "restore");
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
  if (copy) {
    cpSync(root, restored, { recursive: true });
  }
  const qualify: FileCheckpointQualifier = ({ previous, tail }) =>
    prepareGenerationResetCheckpoint(
      tail.events,
      { head, messageIds: new Set(["closed"]), registryRevision: 1, wakeEventSequences: new Set() },
      anchor,
      previous,
    );
  return { head, journal, qualify, restored, root };
}

it("retires only the reset's exact manifest and resumes a partial unlink while the fence survives", () => {
  const { head, journal, qualify, restored, root } = fixture();
  const prepared = prepareFileHistoryReset(root, restored, qualify);
  expect(prepared.retirement.files.map(({ path }) => path)).toContain(CLOSED_PATH);
  expect(prepared.retirement.files.map(({ path }) => path)).not.toContain(OPEN_PATH);
  expect(prepared.retirement.files.map(({ path }) => path)).not.toContain(DISPOSITION);
  expect(prepared.retirement.files.map(({ path }) => path)).not.toContain(UNKNOWN);
  const selected = selectFileHistoryReset(root, restored, prepared, qualify);
  const approved = verifyFileHistoryRetirement(root, restored, prepared, selected);
  expect(approved.head).toEqual(head);
  expect(readFileJournalFence(root)).toBeDefined();
  expect(() => journal.events()).toThrow("journal-corrupt");
  const marker = join(root, "journal", `history-retirement-${selected.id}.json`);
  expect(existsSync(marker)).toBe(false);

  unlinkSync(join(root, CLOSED_PATH));
  expect(() => verifyFileHistoryRetirement(root, restored, prepared, selected)).toThrow(
    "history-retirement-files-changed",
  );
  cpSync(join(restored, CLOSED_PATH), join(root, CLOSED_PATH));
  // Simulate a stop after publishing the intent and unlinking the first approved companion.
  writeFileSync(
    marker,
    `${canonicalJson({ manifestDigest: prepared.retirement.digest, schema: 1, selection: selected })}\n`,
  );
  unlinkSync(join(root, CLOSED_PATH));
  expect(retireFileHistoryPaths(root, restored, prepared, approved)).toEqual({
    alreadyAbsent: 1,
    removed: prepared.retirement.files.length - 1,
  });
  expect(retireFileHistoryPaths(root, restored, prepared, approved)).toEqual({
    alreadyAbsent: prepared.retirement.files.length,
    removed: 0,
  });
  expect(sourceHead(readFileCheckpointSource(root))).toEqual(head);
  expect(readFileCheckpointSource(root).archives).toEqual([]);
  expect(readFileJournalFence(root)).toBeDefined();
  for (const path of [OPEN_PATH, DISPOSITION, UNKNOWN]) {
    expect(existsSync(join(root, path))).toBe(true);
  }
  expect(existsSync(join(restored, CLOSED_PATH))).toBe(true);

  const writer = Store.openFileProjection(TEST_CLOCK, root, {
    ...selectedFileCheckpoint(root)!,
    records: () => [],
  });
  const { event } = writer.append({
    actor: ACTOR,
    key: "after-reset",
    kind: "fixture.append",
    payload: {},
  });
  writer.close();
  expect(event).toMatchObject({ prevHash: head.hash, seq: head.seq + 1 });
  expect(selectFileHistoryReset(root, restored, prepared, qualify)).toEqual(selected);
  expect(() => retireFileHistoryPaths(root, restored, prepared, approved)).toThrow(
    "history-retirement-custody-changed",
  );
});

const CUSTODY = "1".repeat(64);
const APPROVAL = "operator:synthetic-approval";

it("plans read-only, checks the peak budget and keeps only a compact no-copy receipt", () => {
  const { head, journal, qualify, restored, root } = fixture(false);
  const directory = join(root, "journal");
  const before = readdirSync(directory).sort();
  const plan = planFileHistoryPrune(root, qualify, CUSTODY);
  expect(planFileHistoryPrune(root, qualify, CUSTODY)).toEqual(plan);
  expect(plan.baseHead).toEqual(head);
  expect(plan.stagingBytes).toBeGreaterThan(plan.checkpointBytes);
  expect(planFileHistoryPrune(root, qualify, "2".repeat(64)).digest).not.toBe(plan.digest);
  const options = {
    approval: APPROVAL,
    checkBudget: () => {},
    custody: CUSTODY,
    planDigest: plan.digest,
  };
  expect(() =>
    applyFileHistoryPrune(root, qualify, {
      ...options,
      checkBudget: (bytes) => {
        expect(bytes).toBe(plan.stagingBytes);
        throw new Error("budget refused");
      },
    }),
  ).toThrow("budget refused");
  expect(readdirSync(directory).sort()).toEqual(before);
  expect(readFileJournalFence(root)).toBeUndefined();

  const receipt = applyFileHistoryPrune(root, qualify, options);
  expect(receipt).toMatchObject({
    alreadyAbsent: 0,
    approval: APPROVAL,
    plan,
    removed: plan.retirementFiles,
  });
  expect(receipt.selection.id).toBe(plan.selectionId);
  expect(existsSync(restored)).toBe(false);
  expect(existsSync(join(root, CLOSED_PATH))).toBe(false);
  expect(existsSync(join(root, OPEN_PATH))).toBe(true);
  const receiptPath = join(directory, `history-prune-receipt-${plan.digest}.json`);
  expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toEqual(receipt);
  expect(readdirSync(directory)).not.toContain("history-prune-intent.json");
  expect(readdirSync(directory)).not.toContain(`history-retirement-${plan.selectionId}.json`);
  expect(() => journal.events()).toThrow("journal-corrupt");
  expect(applyFileHistoryPrune(root, qualify, options)).toEqual(receipt);
  expect(() => applyFileHistoryPrune(root, qualify, { ...options, approval: "other" })).toThrow(
    "history-prune-approval-invalid",
  );
});

it("classifies an append during preview as a changed active head", () => {
  const { journal, qualify, root } = fixture(false);
  const writer = Store.openFileProjection(TEST_CLOCK, root, { journal, records: () => [] });
  const racingQualifier: FileCheckpointQualifier = (source) => {
    const candidate = qualify(source);
    writer.append({
      actor: ACTOR,
      key: "append-after-snapshot",
      kind: "fixture.append",
      payload: {},
    });
    return candidate;
  };
  try {
    expect(() => planFileHistoryPrune(root, racingQualifier, CUSTODY)).toThrow(
      "checkpoint-source-head-changed: new batch after snapshot",
    );
    expect(readFileJournalFence(root)).toBeUndefined();
    expect(journal.events().at(-1)?.key).toBe("append-after-snapshot");
  } finally {
    writer.close();
  }
});

it("retires an exact fenced projection and preserves direct evidence and altered copies", () => {
  const { journal, root } = fixture(false);
  const anchor = journal.events()[0]!;
  const qualify: FileCheckpointQualifier = (source) =>
    prepareGenerationResetCheckpoint(
      source.tail.events,
      {
        head: sourceHead(source),
        messageIds: source.previous === undefined ? new Set(["closed"]) : new Set(),
        registryRevision: 1,
        wakeEventSequences: new Set(),
      },
      anchor,
      source.previous,
    );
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
  const old = planFileHistoryPrune(root, qualify, CUSTODY);
  applyFileHistoryPrune(root, qualify, {
    approval: APPROVAL,
    checkBudget: () => {},
    custody: CUSTODY,
    planDigest: old.digest,
  });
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
  const options = { measureStorage: true, retireProjections: true };
  const plan = planFileHistoryPrune(root, qualify, CUSTODY, options);
  expect(plan.storage?.reclaimableBytes).toBeGreaterThan(0);
  expect(
    applyFileHistoryPrune(root, qualify, {
      ...options,
      approval: APPROVAL,
      checkBudget: () => {},
      custody: CUSTODY,
      planDigest: plan.digest,
    }).removed,
  ).toBe(plan.retirementFiles);
  expect(existsSync(join(root, unreferenced))).toBe(false);
  expect(existsSync(join(root, disposition))).toBe(false);
  expect(existsSync(join(root, referenced))).toBe(true);
  expect(existsSync(join(root, enriched))).toBe(true);
  expect(readFileJournalFence(root)).toBeDefined();
  expect(readFileCheckpointSource(root).events.find(({ key }) => key === original.key)).toEqual(
    original,
  );
});

it("drops an unfenced stale intent and leaves accepted later writes and files intact", () => {
  const { journal, qualify, root } = fixture(false);
  const plan = planFileHistoryPrune(root, qualify, CUSTODY);
  const options = {
    approval: APPROVAL,
    checkBudget: () => {},
    custody: CUSTODY,
    planDigest: plan.digest,
  };
  expect(() =>
    applyFileHistoryPrune(root, qualify, {
      ...options,
      checkBudget: (bytes) => {
        if (bytes < plan.stagingBytes) {
          throw new Error("interrupted before stage");
        }
      },
    }),
  ).toThrow("interrupted before stage");
  expect(planFileHistoryPrune(root, qualify, CUSTODY)).toEqual(plan);
  const writer = Store.openFileProjection(TEST_CLOCK, root, { journal, records: () => [] });
  const { event } = writer.append({
    actor: ACTOR,
    key: "accepted-after-intent",
    kind: "fixture.append",
    payload: {},
  });
  writer.close();
  expect(() => applyFileHistoryPrune(root, qualify, options)).toThrow(
    "checkpoint-source-head-changed",
  );
  expect(existsSync(join(root, "journal", "history-prune-intent.json"))).toBe(false);
  expect(journal.events().at(-1)).toEqual(event);
  expect(existsSync(join(root, CLOSED_PATH))).toBe(true);
  expect(readFileJournalFence(root)).toBeUndefined();
});

it("releases an exact stale owned stage and reservation before a fence", () => {
  const { qualify, root } = fixture(false);
  const directory = join(root, "journal");
  const plan = planFileHistoryPrune(root, qualify, CUSTODY);
  const options = {
    approval: APPROVAL,
    checkBudget: (bytes: number) => {
      if (bytes < plan.stagingBytes) {
        throw new Error("interrupted before stage");
      }
    },
    custody: CUSTODY,
    planDigest: plan.digest,
  };
  expect(() => applyFileHistoryPrune(root, qualify, options)).toThrow("interrupted before stage");
  const { checkpoint } = qualify(readFileCheckpointSource(root));
  reserveFileJournal(root, { head: plan.baseHead, id: plan.selectionId, registryRevision: 1 });
  const basename = `checkpoint-${plan.selectionId}.json`;
  const staged = join(directory, basename);
  const orphan = join(directory, `.${basename}.42.0123456789ab.tmp`);
  writeFileSync(staged, `${canonicalJson(checkpoint)}\n`);
  writeFileSync(orphan, "partial durable write");
  expect(() =>
    applyFileHistoryPrune(root, qualify, { ...options, custody: "2".repeat(64) }),
  ).toThrow("history-prune-custody-changed");
  for (const path of [staged, orphan, join(directory, "history-prune-intent.json")]) {
    expect(existsSync(path)).toBe(false);
  }
  expect(readFileJournalReservation(root)).toBeUndefined();
  expect(readFileJournalFence(root)).toBeUndefined();
  expect(existsSync(join(root, CLOSED_PATH))).toBe(true);
});

it("retires an authenticated companion from a previously pruned tail after late closure", () => {
  const { qualify, root } = fixture(false);
  const first = planFileHistoryPrune(root, qualify, CUSTODY);
  const options = {
    approval: APPROVAL,
    checkBudget: () => {},
    custody: CUSTODY,
    planDigest: first.digest,
  };
  const { selection: prior } = applyFileHistoryPrune(root, qualify, options);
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
  const plan = planFileHistoryPrune(root, secondQualifier, CUSTODY);
  const second = applyFileHistoryPrune(root, secondQualifier, {
    ...options,
    planDigest: plan.digest,
  });
  expect(second.removed).toBe(plan.retirementFiles);
  expect(existsSync(join(root, OPEN_PATH))).toBe(false);
  expect(readFileJournalFence(root)).toBeDefined();
  expect(readFileJournalFence(join(root, "journal", `tail-${prior.id}`))).toBeDefined();
  expect(sourceHead(readFileCheckpointSource(root))).toEqual(second.selection.head);
  expect(existsSync(join(root, DISPOSITION))).toBe(true);
});

it("resumes the exact selected intent after a fresh write and partial retirement", () => {
  const { qualify, root } = fixture(false);
  const directory = join(root, "journal");
  const plan = planFileHistoryPrune(root, qualify, CUSTODY);
  const options = {
    approval: APPROVAL,
    checkBudget: () => {},
    custody: CUSTODY,
    planDigest: plan.digest,
  };
  expect(() =>
    applyFileHistoryPrune(root, qualify, {
      ...options,
      checkBudget: (bytes) => {
        if (bytes < plan.stagingBytes) {
          throw new Error("interrupted before stage");
        }
      },
    }),
  ).toThrow("interrupted before stage");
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
  writeFileSync(
    join(directory, `history-retirement-${selection.id}.json`),
    `${canonicalJson({ manifestDigest: plan.retirementDigest, schema: 1, selection })}\n`,
  );
  unlinkSync(join(root, CLOSED_PATH));
  const finished = applyFileHistoryPrune(root, qualify, {
    ...options,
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

it("rejects a changed source head and refuses a replaced allowlist before fencing", () => {
  const { journal, qualify, restored, root } = fixture();
  const prepared = prepareFileHistoryReset(root, restored, qualify);
  const changed = { ...prepared, retirement: { ...prepared.retirement, files: [] } };
  expect(() => selectFileHistoryReset(root, restored, changed, qualify)).toThrow(
    "history-retirement-manifest-invalid",
  );
  const writer = Store.openFileProjection(TEST_CLOCK, root, { journal, records: () => [] });
  writer.append({ actor: ACTOR, key: "late", kind: "fixture.later", payload: {} });
  writer.close();
  expect(() => selectFileHistoryReset(root, restored, prepared, qualify)).toThrow(
    "checkpoint-source-head-changed",
  );
  expect(readFileJournalFence(root)).toBeUndefined();
});
