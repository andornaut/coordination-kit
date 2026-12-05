import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { TEST_CLOCK } from "../../../core/testFixtures.ts";
import { Store } from "../../db.ts";
import { sha256 } from "../../eventCodec.ts";
import { GENESIS, type StoredEvent } from "../../types.ts";
import type { CompactionCheckpoint } from "./checkpoint.ts";
import * as generation from "./generation.ts";
import * as generationSource from "./generationSource.ts";
import {
  type LegacyArchiveActivationReceipt,
  readLegacyArchivedBody,
} from "./legacyArchiveRead.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const ACTOR = { nativeId: "00000000-0000-4000-8000-000000000002", role: "archive-owner" };
const BODY = "Fixture archived body.";
const BODY_DIGEST = sha256(BODY);

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const original: StoredEvent = {
    actor: ACTOR,
    at: TEST_CLOCK().toISOString(),
    hash: "1".repeat(64),
    key: `msg.imported:${ID}`,
    kind: "msg.imported",
    payload: { body: BODY, bodySha256: BODY_DIGEST, id: ID },
    prevHash: GENESIS,
    seq: 1,
  };
  const baseHead = { hash: original.hash, seq: original.seq };
  const archivedEntry = {
    event: { ...original, payload: { bodySha256: BODY_DIGEST, id: ID } },
    legacyArchive: { completionFingerprints: [], provenance: "import-only" as const },
    reducedDigest: "2".repeat(64),
  };
  const checkpoint: CompactionCheckpoint = {
    anchor: { hash: GENESIS, seq: 0 },
    entries: [archivedEntry],
    head: baseHead,
    registryRevision: 1,
    schema: 3,
  };
  const receipt: LegacyArchiveActivationReceipt = {
    baseHead,
    checkpoint: { digest: "3".repeat(64), head: baseHead },
    id: "00000000-0000-4000-8000-000000000003",
    registryRevision: 1,
    restored: "/fixture/restore",
    restoreDigest: "4".repeat(64),
  };
  const proof = vi
    .spyOn(generationSource, "readCommittedFileCheckpoint")
    .mockReturnValue(checkpoint);
  const source = vi.spyOn(generation, "readVerifiedFileCheckpointRestore").mockReturnValue({
    archives: [],
    events: [original],
    previous: undefined,
    tail: { events: [original], records: [] },
  });
  return { archivedEntry, checkpoint, original, proof, receipt, source };
}

it("returns only the exact receipt-bound archived original and its provenance", () => {
  const { proof, receipt, source } = fixture();
  const selection = { ...receipt.checkpoint, id: receipt.id };
  expect(readLegacyArchivedBody("/fixture/live", receipt, ID)).toEqual({
    baseHead: receipt.baseHead,
    body: BODY,
    bodySha256: BODY_DIGEST,
    checkpoint: selection,
    id: ID,
    originalSeq: 1,
    provenance: "import-only",
    restoreDigest: receipt.restoreDigest,
  });
  expect(proof).toHaveBeenCalledExactlyOnceWith("/fixture/live", selection);
  expect(source).toHaveBeenCalledExactlyOnceWith("/fixture/live", receipt.restored, receipt);
});

it("refuses a changed base, unmarked reduction, and wrong restored original", () => {
  const { archivedEntry, checkpoint, original, proof, receipt, source } = fixture();
  expect(() =>
    readLegacyArchivedBody(
      "/fixture/live",
      { ...receipt, baseHead: { ...receipt.baseHead, hash: GENESIS } },
      ID,
    ),
  ).toThrow("legacy-archive-receipt-mismatch");
  const { event, reducedDigest } = archivedEntry;
  const reduced = { event, reducedDigest };
  proof.mockReturnValueOnce({ ...checkpoint, entries: [reduced] });
  expect(() => readLegacyArchivedBody("/fixture/live", receipt, ID)).toThrow(
    "legacy-archive-original-unavailable",
  );
  expect(source).not.toHaveBeenCalled();

  const wrong = { ...original, payload: { ...original.payload, body: "Another original." } };
  source.mockReturnValueOnce({
    archives: [],
    events: [wrong],
    previous: undefined,
    tail: { events: [wrong], records: [] },
  });
  expect(() => readLegacyArchivedBody("/fixture/live", receipt, ID)).toThrow(
    "legacy-archive-original-mismatch",
  );
});

it("recovers the actual archived body from a committed ancestor and its pinned restore", () => {
  const base = mkdtempSync(join(tmpdir(), "legacy-archive-read-"));
  const root = join(base, "live");
  const restored = join(base, "restore");
  const secondRestore = join(base, "second-restore");
  const store = Store.open(TEST_CLOCK, root);
  const first = store.append({ actor: ACTOR, key: "anchor", kind: "fixture.anchor", payload: {} });
  const anchor = { hash: first.event.hash, seq: first.event.seq };
  store.append({
    actor: { nativeId: null, role: null },
    key: `msg.imported:${ID}`,
    kind: "msg.imported",
    payload: {
      body: BODY,
      bodySha256: BODY_DIGEST,
      createdAt: TEST_CLOCK().toISOString(),
      from: ACTOR.role,
      id: ID,
      intent: "queue",
      links: [],
      state: "handled",
      to: ACTOR.role,
    },
  });
  store.transaction(() => {
    for (let index = 0; index < 103; index += 1) {
      store.append({
        actor: ACTOR,
        key: `session-${index}`,
        kind: "session.started",
        payload: {
          cwd: `/fixture/${index}`,
          harness: "codex",
          nativeId: ACTOR.nativeId,
          role: ACTOR.role,
          version: "1.0.0",
        },
      });
    }
  });
  const head = store.head();
  store.close();
  cpSync(root, restored, { recursive: true });
  const qualify = (seq: number, archive = false) =>
    generation.fileCheckpointQualifier(
      () => ({
        ...(archive ? { legacyArchiveMessageIds: new Set([ID]) } : {}),
        registeredGames: new Set(),
        registeredRoles: new Set([ACTOR.role]),
        registryRevision: 1,
        verifiedEvidence: {
          head,
          messageIds: new Set(archive ? [ID] : []),
          registryRevision: 1,
          routineEventSequences: new Set([seq]),
        },
      }),
      anchor,
    );
  const firstPrepared = generation.prepareFileCheckpoint(root, restored, qualify(3, true));
  const firstSelected = generation.selectFileCheckpoint(
    root,
    restored,
    firstPrepared,
    qualify(3, true),
  );
  cpSync(root, secondRestore, { recursive: true });
  const secondPrepared = generation.prepareFileCheckpoint(root, secondRestore, qualify(4));
  generation.selectFileCheckpoint(root, secondRestore, secondPrepared, qualify(4));

  expect(generationSource.readCommittedFileCheckpoint(root, firstSelected)).toMatchObject({
    head,
    schema: 3,
  });
  expect(
    readLegacyArchivedBody(root, { ...firstPrepared, checkpoint: firstSelected, restored }, ID),
  ).toMatchObject({
    body: BODY,
    bodySha256: BODY_DIGEST,
    originalSeq: 2,
    provenance: "import-only",
  });
  expect(() =>
    generationSource.readCommittedFileCheckpoint(root, { ...firstSelected, id: ID }),
  ).toThrow("checkpoint-generation-unavailable");
  expect(() =>
    generationSource.readCommittedFileCheckpoint(root, { ...firstSelected, digest: GENESIS }),
  ).toThrow("checkpoint-proof-mismatch");
  const source = generation.readVerifiedFileCheckpointRestore(root, restored, firstPrepared);
  expect(generationSource.sourceHead(source)).toEqual(head);
  expect(() =>
    generation.readVerifiedFileCheckpointRestore(root, secondRestore, firstPrepared),
  ).toThrow("checkpoint-restore-mismatch");
});
