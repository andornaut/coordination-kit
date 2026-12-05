import { cpSync, existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { TEST_CLOCK } from "../../../core/testFixtures.ts";
import { Store } from "../../db.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import { openFileJournal, readFileJournalFence } from "../journal.ts";
import {
  type FileCheckpointQualifier,
  prepareFileHistoryReset,
  readFileCheckpointSource,
  retireFileHistoryPaths,
  selectedFileCheckpoint,
  selectFileHistoryReset,
  sourceHead,
  verifyFileHistoryRetirement,
} from "./generation.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";

const ACTOR = { nativeId: "00000000-0000-4000-8000-000000000001", role: "tester" };
const CLOSED_PATH = "roles/tester/messages/closed.json";
const OPEN_PATH = "roles/tester/messages/open.json";
const DISPOSITION = "roles/tester/messages/disposition.json";
const UNKNOWN = "roles/tester/unknown.json";
const BODY = "Message to retire in the synthetic journal.";

function fixture() {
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
        const { hash, kind, payload, seq } = event;
        const data = { hash, kind, payload, seq };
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
  cpSync(root, restored, { recursive: true });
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
