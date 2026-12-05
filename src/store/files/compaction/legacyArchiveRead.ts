import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import { StoreError } from "../../types.ts";
import type { CheckpointHead, CheckpointReceipt, CheckpointSelection } from "./checkpoint.ts";
import { type PreparedFileCheckpoint, readVerifiedFileCheckpointRestore } from "./generation.ts";
import { readCommittedFileCheckpoint } from "./generationSource.ts";

export interface LegacyArchiveActivationReceipt extends PreparedFileCheckpoint {
  readonly checkpoint: CheckpointReceipt;
  readonly restored: string;
}

export interface LegacyArchivedBody {
  readonly id: string;
  readonly body: string;
  readonly bodySha256: string;
  readonly originalSeq: number;
  readonly provenance: "import-only" | "recipient-closed";
  readonly checkpoint: CheckpointSelection;
  readonly baseHead: CheckpointHead;
  readonly restoreDigest: string;
}

/** Recover one marked original from its exact receipt-bound independent restore. */
export function readLegacyArchivedBody(
  liveRoot: string,
  receipt: LegacyArchiveActivationReceipt,
  id: string,
): LegacyArchivedBody {
  if (!isCanonicalUuid(id) || !isCanonicalUuid(receipt.id)) {
    throw new StoreError("legacy-archive-id-invalid");
  }
  const { baseHead, restoreDigest } = receipt;
  const selected = { ...receipt.checkpoint, id: receipt.id };
  const checkpoint = readCommittedFileCheckpoint(liveRoot, selected);
  const base = checkpoint.entries[baseHead.seq - 1]?.event;
  if (
    checkpoint.registryRevision !== receipt.registryRevision ||
    base?.seq !== baseHead.seq ||
    base.hash !== baseHead.hash
  ) {
    throw new StoreError("legacy-archive-receipt-mismatch");
  }
  const entry = checkpoint.entries.find(
    ({ event }) =>
      (event.kind === "msg.imported" || event.kind === "msg.sent") && event.payload.id === id,
  );
  const archive = entry !== undefined && "legacyArchive" in entry ? entry.legacyArchive : null;
  const provenance = isRecord(archive) ? archive.provenance : undefined;
  if (
    entry?.reducedDigest === undefined ||
    (provenance !== "import-only" && provenance !== "recipient-closed") ||
    entry.event.payload.body !== undefined ||
    entry.event.seq > baseHead.seq
  ) {
    throw new StoreError("legacy-archive-original-unavailable");
  }

  const restored = readVerifiedFileCheckpointRestore(liveRoot, receipt.restored, receipt);
  if (
    canonicalJson(restored.previous?.selection ?? null) !==
    canonicalJson(checkpoint.predecessor ?? null)
  ) {
    throw new StoreError("checkpoint-restore-mismatch");
  }
  const { event } = entry;
  const original = restored.events[event.seq - 1];
  const body = original?.payload.body;
  const bodySha256 = event.payload.bodySha256;
  if (
    original === undefined ||
    original.seq !== event.seq ||
    original.kind !== event.kind ||
    original.key !== event.key ||
    original.hash !== event.hash ||
    original.payload.id !== id ||
    original.payload.bodySha256 !== bodySha256 ||
    typeof bodySha256 !== "string" ||
    typeof body !== "string" ||
    sha256(body) !== bodySha256
  ) {
    throw new StoreError("legacy-archive-original-mismatch");
  }
  return {
    baseHead,
    body,
    bodySha256,
    checkpoint: selected,
    id,
    originalSeq: event.seq,
    provenance,
    restoreDigest,
  };
}
