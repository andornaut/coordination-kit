import type { Store } from "./db.ts";
import type { CheckpointReceipt } from "./files/compaction/checkpoint.ts";
import type { FileJournal, FileRecord } from "./files/journal.ts";
import type { ProjectionIndex } from "./projectionIndex.ts";
import type { StoredEvent } from "./types.ts";

export interface FileProjection {
  /** Optional replay prefix and its independently qualified receipt. The journal supplies the tail. */
  readonly checkpoint?: { readonly value: unknown; readonly receipt: CheckpointReceipt };
  /** The canonical journal owns serialization and publishes a complete transaction. */
  readonly journal: Pick<FileJournal, "events" | "withWriter">;
  readonly assertCurrent?: () => void;
  readonly records: (
    index: ProjectionIndex,
    previousSeq: number,
    events: readonly StoredEvent[],
    history: Pick<Store, "events">,
  ) => readonly FileRecord[];
}
