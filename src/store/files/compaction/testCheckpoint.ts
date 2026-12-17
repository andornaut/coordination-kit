// Test fixtures: checkpoints as Coordination Kit 19 store compaction sealed them, so replay tests
// cover compacted stores written before compaction was removed. Synthetic IDs only.
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import { buildLegacyArchiveMetadata, legacyArchiveCloses } from "../../legacyArchive.ts";
import type { StoredEvent } from "../../types.ts";
import {
  type CheckpointEntry,
  type CheckpointHead,
  type CheckpointReceipt,
  type CompactionCheckpoint,
  reduceAtAnchor,
} from "./checkpoint.ts";

function headOf({ hash, seq }: CheckpointHead): CheckpointHead {
  return { hash, seq };
}

/**
 * Seal `events` with the events at `reduced` sequences reduced, as schema 2, or as schema 3 when
 * `archived` names message IDs that also keep legacy archive metadata.
 */
export function legacyCheckpoint(
  events: readonly StoredEvent[],
  anchor: CheckpointHead,
  reduced: ReadonlySet<number>,
  archived: ReadonlySet<string> = new Set(),
): { readonly checkpoint: CompactionCheckpoint; readonly receipt: CheckpointReceipt } {
  const closes = legacyArchiveCloses(events, archived);
  const entries = events.map((event): CheckpointEntry => {
    if (!reduced.has(event.seq)) {
      return { event };
    }
    const entry = reduceAtAnchor(event, anchor.seq);
    const { id } = event.payload;
    return typeof id === "string" && archived.has(id)
      ? { ...entry, legacyArchive: buildLegacyArchiveMetadata(event, closes) }
      : entry;
  });
  const head = headOf(events.at(-1)!);
  const checkpoint: CompactionCheckpoint = {
    anchor: headOf(anchor),
    entries,
    head,
    registryRevision: 7,
    schema: archived.size > 0 ? 3 : 2,
  };
  return { checkpoint, receipt: { digest: sha256(canonicalJson(checkpoint)), head } };
}
