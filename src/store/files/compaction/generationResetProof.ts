import { MEMORY, READ_ONLY_CLOCK, Store } from "../../db.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import type { FileProjection } from "../../fileProjection.ts";
import { ensure, type StoredEvent, StoreError } from "../../types.ts";
import type { CheckpointHead } from "./checkpoint.ts";
import { prepareGenerationResetCheckpoint } from "./generationResetCheckpoint.ts";
import {
  generationResetActiveState,
  generationResetScope,
  type RetainedBodyRetirement,
} from "./generationResetScope.ts";
import { type FileCheckpointSource, sourceHead } from "./generationSource.ts";

function replay(tail: readonly StoredEvent[], checkpoint?: FileProjection["checkpoint"]): Store {
  return Store.openFileProjection(READ_ONLY_CLOCK, MEMORY, {
    ...(checkpoint === undefined ? {} : { checkpoint }),
    journal: {
      events: (after = 0) => tail.filter(({ seq }) => seq > after),
      withWriter: () => {
        throw new StoreError("store-read-only");
      },
    },
    records: () => [],
  });
}

/** Build and replay a generation in memory from the exact verified source. */
export function qualifyGenerationReset(
  anchor: CheckpointHead,
  registryRevision: number,
  source: FileCheckpointSource,
  exact?: RetainedBodyRetirement,
) {
  ensure(
    exact === undefined ||
      !source.previous?.checkpoint.entries.some(
        ({ bodyRetired, legacyArchive }) => legacyArchive !== undefined && bodyRetired !== true,
      ),
    "history-prune-retained-body-archive-in-use",
  );
  const head = sourceHead(source);
  const before = replay(
    source.tail.events,
    source.previous === undefined
      ? undefined
      : { receipt: source.previous.selection, value: source.previous.checkpoint },
  );
  try {
    const scope = generationResetScope(before, exact);
    const built = prepareGenerationResetCheckpoint(
      source.tail.events,
      {
        head,
        messageIds: scope.retireMessageIds,
        registryRevision,
        wakeEventSequences: scope.retireWakeSequences,
      },
      anchor,
      source.previous,
    );
    const after = replay([], { receipt: built.receipt, value: built.checkpoint });
    try {
      const active = canonicalJson(generationResetActiveState(before, scope));
      ensure(
        canonicalJson(generationResetActiveState(after, scope)) === active &&
          canonicalJson(after.head()) === canonicalJson(head),
        "generation-reset-replay-mismatch",
      );
      return {
        ...built,
        proof: {
          activeSha256: sha256(active),
          head,
          inventory: scope.inventory,
          registryRevision,
          stateEquivalent: true as const,
        },
      };
    } finally {
      after.close();
    }
  } finally {
    before.close();
  }
}
