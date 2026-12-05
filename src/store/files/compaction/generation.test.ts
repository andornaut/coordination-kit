import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { TEST_CLOCK } from "../../../core/testFixtures.ts";
import { Store } from "../../db.ts";
import {
  openFileJournal,
  readFileJournalFence,
  readFileJournalReservation,
  reserveFileJournalHead,
} from "../journal.ts";
import type { CheckpointHead } from "./checkpoint.ts";
import {
  fileCheckpointQualifier,
  prepareFileCheckpoint,
  selectFileCheckpoint,
} from "./generation.ts";
import {
  readFileCheckpointPreview,
  readFileCheckpointSource,
  selectedFileCheckpoint,
  sourceHead,
} from "./generationSource.ts";

const ROLE = "fixture-kit";
const NATIVE_ID = "00000000-0000-4000-8000-000000000011";
const ACTOR = { nativeId: NATIVE_ID, role: ROLE };

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "coordination-checkpoint-generation-"));
  const root = join(base, "source");
  const restored = join(base, "restored");
  const journal = openFileJournal(root);
  const store = Store.openFileProjection(TEST_CLOCK, root, { journal, records: () => [] });
  const first = store.append({ actor: ACTOR, key: "anchor", kind: "fixture.anchor", payload: {} });
  const anchor = { hash: first.event.hash, seq: first.event.seq };
  store.transaction(() => {
    for (let index = 0; index <= 100; index += 1) {
      store.append({
        actor: ACTOR,
        key: `session-${index}`,
        kind: "session.started",
        payload: {
          cwd: `/fixture/${index}`,
          harness: "codex",
          nativeId: NATIVE_ID,
          role: ROLE,
          version: "3.4.4",
        },
      });
    }
  });
  const head = store.head();
  store.close();
  cpSync(root, restored, { recursive: true });
  const scope = {
    registeredGames: new Set<string>(),
    registeredRoles: new Set([ROLE]),
    registryRevision: 1,
    verifiedEvidence: {
      head,
      messageIds: new Set<string>(),
      registryRevision: 1,
      routineEventSequences: new Set([2]),
    },
  };
  return { anchor, head, journal, restored, root, scope };
}

function qualifier(scope: ReturnType<typeof fixture>["scope"], anchor: CheckpointHead) {
  return fileCheckpointQualifier(() => scope, anchor);
}

it("fences the old journal and opens an exact selected generation using a separate restore", () => {
  const { anchor, head, journal, restored, root, scope } = fixture();
  const oldBatch = join(root, "journal", "batches", "0000000000000001.json");
  const oldBytes = readFileSync(oldBatch);
  const qualify = qualifier(scope, anchor);
  const prepared = prepareFileCheckpoint(root, restored, qualify);
  expect(prepared.baseHead).toEqual(head);
  expect(readFileJournalReservation(root)).toBeUndefined();
  expect(selectedFileCheckpoint(root)).toBeUndefined();
  expect(() =>
    selectFileCheckpoint(
      root,
      restored,
      prepared,
      fileCheckpointQualifier(() => ({ ...scope, registryRevision: 2 }), anchor),
    ),
  ).toThrow("checkpoint-evidence-mismatch");
  expect(selectedFileCheckpoint(root)).toBeUndefined();

  const selection = selectFileCheckpoint(root, restored, prepared, qualify);
  expect(selectFileCheckpoint(root, restored, prepared, qualify)).toEqual(selection);
  expect(selection).toMatchObject({ head, id: prepared.id });
  expect(() => journal.events()).toThrow("journal-corrupt");
  expect(readFileSync(oldBatch)).toEqual(oldBytes);

  const selected = selectedFileCheckpoint(root)!;
  const replay = Store.openFileProjection(TEST_CLOCK, root, { ...selected, records: () => [] });
  try {
    expect(replay.verify().head).toEqual(head);
    expect(replay.eventByKey("session-0")?.payload.cwd).toBeUndefined();
    const next = replay.append({ actor: ACTOR, key: "after", kind: "fixture.append", payload: {} });
    expect(next.event).toMatchObject({ prevHash: head.hash, seq: head.seq + 1 });
    expect(selected.journal.events()).toEqual([next.event]);
  } finally {
    replay.close();
  }
  expect(openFileJournal(restored).events()).toHaveLength(head.seq);
});

it("previews only the verified selected checkpoint and committed tail", () => {
  const { anchor, head, restored, root, scope } = fixture();
  const qualify = qualifier(scope, anchor);
  const selection = selectFileCheckpoint(
    root,
    restored,
    prepareFileCheckpoint(root, restored, qualify),
    qualify,
  );
  const retiredBatch = join(root, "journal", "batches", "0000000000000001.json");
  writeFileSync(retiredBatch, "broken retired batch\n");
  const emptyPreview = readFileCheckpointPreview(root);
  expect(emptyPreview.source.previous?.selection).toEqual(selection);
  expect(sourceHead(emptyPreview.source)).toEqual(head);
  expect(emptyPreview.source.tail.events).toEqual([]);
  expect(emptyPreview.source).not.toHaveProperty("archives");
  emptyPreview.assertCurrent();
  expect(() => readFileCheckpointSource(root)).toThrow("journal-corrupt");
  expect(readFileSync(retiredBatch, "utf8")).toBe("broken retired batch\n");
  const selected = selectedFileCheckpoint(root)!;
  const replay = Store.openFileProjection(TEST_CLOCK, root, { ...selected, records: () => [] });
  const next = replay.append({ actor: ACTOR, key: "next", kind: "fixture.append", payload: {} });
  replay.close();

  expect(() => emptyPreview.assertCurrent()).toThrow("checkpoint-source-head-changed");
  const preview = readFileCheckpointPreview(root);
  expect(preview.source.tail.events).toEqual([next.event]);
  expect(preview.source.events.at(-1)).toEqual(next.event);
  preview.assertCurrent();
  expect(readFileJournalReservation(root)).toBeUndefined();
  expect(readFileJournalReservation(join(root, "journal", `tail-${selection.id}`))).toBeUndefined();
});

it("rejects a replacement selection even if its committed head is the same", () => {
  const { anchor, head, restored, root, scope } = fixture();
  const preview = readFileCheckpointPreview(root);
  const qualify = qualifier(scope, anchor);
  expect(sourceHead(preview.source)).toEqual(head);
  expect(preview.source.previous).toBeUndefined();
  const selected = selectFileCheckpoint(
    root,
    restored,
    prepareFileCheckpoint(root, restored, qualify),
    qualify,
  );
  expect(selected.head).toEqual(head);
  expect(() => preview.assertCurrent()).toThrow("checkpoint-source-head-changed");
});

it("refuses a restore that is not a prefix of the live journal", () => {
  const { anchor, restored, root, scope } = fixture();
  const qualify = qualifier(scope, anchor);
  const prepared = prepareFileCheckpoint(root, restored, qualify);
  const other = Store.openFileProjection(TEST_CLOCK, restored, {
    journal: openFileJournal(restored),
    records: () => [],
  });
  try {
    other.append({ actor: ACTOR, key: "restore-only", kind: "fixture.later", payload: {} });
  } finally {
    other.close();
  }
  expect(() => prepareFileCheckpoint(root, restored, qualify)).toThrow(
    "checkpoint-restore-mismatch",
  );
  expect(() =>
    selectFileCheckpoint(root, restored, { ...prepared, restoreDigest: "0".repeat(64) }, qualify),
  ).toThrow("checkpoint-restore-mismatch");
  expect(readFileJournalReservation(root)).toBeUndefined();
});

it("reports pending after a fence interruption and resumes only the exact verified selection", () => {
  const { anchor, restored, root, scope } = fixture();
  const qualify = qualifier(scope, anchor);
  expect(() => prepareFileCheckpoint(root, root, qualify)).toThrow(
    "checkpoint-restore-path-invalid",
  );
  const prepared = prepareFileCheckpoint(root, restored, qualify);
  const { receipt } = qualify(readFileCheckpointSource(root));
  const preview = readFileCheckpointPreview(root);
  const stopped = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
      const [, journalModule, root, input] = process.argv;
      const { fenceFileJournal } = await import(journalModule);
      fenceFileJournal(root, JSON.parse(input), () => {}, () => process.kill(process.pid, "SIGKILL"));
    `,
    new URL("../journal.ts", import.meta.url).href,
    root,
    JSON.stringify({ ...receipt, id: prepared.id }),
  ]);
  expect(stopped.signal).toBe("SIGKILL");
  expect(() => preview.assertCurrent()).toThrow("checkpoint-selection-pending");
  expect(() => readFileCheckpointPreview(root)).toThrow("checkpoint-selection-pending");
  expect(() => selectedFileCheckpoint(root)).toThrow("checkpoint-selection-pending");
  expect(existsSync(join(root, "journal", `checkpoint-${prepared.id}.json`))).toBe(false);
  selectFileCheckpoint(root, restored, prepared, qualify);
  expect(selectedFileCheckpoint(root)?.checkpoint?.receipt).toEqual(receipt);
});

it("releases an adopted or new reservation when activation refuses before the fence", () => {
  const { anchor, restored, root, scope } = fixture();
  const prepared = prepareFileCheckpoint(root, restored, qualifier(scope, anchor));
  // The evidence changes after the reservation is taken and before the fence is written.
  let reads = 0;
  const changing = fileCheckpointQualifier(() => {
    reads += 1;
    return reads === 1 ? scope : { ...scope, registryRevision: 2 };
  }, anchor);
  for (const adopted of [true, false]) {
    if (adopted) {
      // An interrupted activation left its own reservation.
      reserveFileJournalHead(root, { id: prepared.id, registryRevision: 1 });
    }
    reads = 0;
    expect(() => selectFileCheckpoint(root, restored, prepared, changing)).toThrow(
      "checkpoint-evidence-mismatch",
    );
    expect(reads).toBe(2);
    expect(readFileJournalReservation(root)).toBeUndefined();
    expect(readFileJournalFence(root)).toBeUndefined();
    expect(selectedFileCheckpoint(root)).toBeUndefined();
  }
  const other = reserveFileJournalHead(root, {
    id: "00000000-0000-4000-8000-000000000021",
    registryRevision: 1,
  });
  expect(() => selectFileCheckpoint(root, restored, prepared, qualifier(scope, anchor))).toThrow(
    "compaction-custody-changed: writer",
  );
  expect(readFileJournalReservation(root)).toEqual(other);
});
