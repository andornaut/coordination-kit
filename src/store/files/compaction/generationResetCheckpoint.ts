import { canonicalJson, sha256 } from "../../eventCodec.ts";
import { buildLegacyArchiveMetadata, legacyArchiveCloses } from "../../legacyArchive.ts";
import { codexWakeProof } from "../../messages/codexWakeProof.ts";
import { isClosedMessageState } from "../../messages/states.ts";
import { type Json, type StoredEvent, StoreError } from "../../types.ts";
import {
  type CheckpointEntry,
  type CheckpointHead,
  type CheckpointPredecessor,
  type CheckpointReceipt,
  type CompactionCheckpoint,
  isRetirableTransportEvent,
  reduceAtAnchor,
  verifyCheckpointInput,
} from "./checkpoint.ts";

export interface GenerationResetScope {
  readonly head: CheckpointHead;
  readonly registryRevision: number;
  /** Exact closed original IDs qualified by a projection and reference audit. */
  readonly messageIds: ReadonlySet<string>;
  /** Exact obsolete wake event sequences qualified by the same audit. */
  readonly wakeEventSequences: ReadonlySet<number>;
}

function messageStates(
  events: readonly StoredEvent[],
  selected: ReadonlySet<string>,
): ReadonlyMap<string, Json | undefined> {
  const states = new Map<string, Json | undefined>();
  for (const { kind, payload } of events) {
    const { id, state } = payload;
    if (typeof id !== "string" || !selected.has(id)) {
      continue;
    }
    switch (kind) {
      case "msg.imported":
      case "msg.sent":
        if (states.has(id)) {
          throw new StoreError("checkpoint-reset-selection-unqualified");
        }
        states.set(id, kind === "msg.sent" ? "sent" : state);
        break;
      case "msg.closed":
        if (states.has(id)) {
          states.set(id, state);
        }
        break;
      case "msg.retained":
        // Historical retentions replay as open delivered messages.
        if (states.has(id)) {
          states.set(id, "delivered");
        }
        break;
    }
  }
  return states;
}

/** Seal one verified retirement selection without changing the event chain or non-transport state. */
export function prepareGenerationResetCheckpoint(
  tail: readonly StoredEvent[],
  scope: GenerationResetScope,
  cutoverAnchor?: CheckpointHead,
  previous?: CheckpointPredecessor,
): { readonly checkpoint: CompactionCheckpoint; readonly receipt: CheckpointReceipt } {
  const { anchor, events, first, head, prefix, reduced } = verifyCheckpointInput(
    tail,
    cutoverAnchor,
    previous,
  );
  if (
    head.seq === 0 ||
    head.seq !== scope.head.seq ||
    head.hash !== scope.head.hash ||
    !Number.isSafeInteger(scope.registryRevision) ||
    scope.registryRevision < 0
  ) {
    throw new StoreError("checkpoint-evidence-mismatch");
  }
  const { messageIds, wakeEventSequences } = scope;
  const states = messageStates(events, messageIds);
  const closes = legacyArchiveCloses(events, messageIds);
  const anchorSeq = anchor.seq || first.seq;
  let messages = 0;
  let wakes = 0;
  const entries = events.map((event): CheckpointEntry => {
    const { id } = event.payload;
    const message =
      (event.kind === "msg.sent" || event.kind === "msg.imported") &&
      typeof id === "string" &&
      messageIds.has(id);
    const wake = wakeEventSequences.has(event.seq);

    if (message) {
      const state = states.get(id);
      if (wake || reduced.has(event.seq) || !isClosedMessageState(state)) {
        throw new StoreError("checkpoint-reset-selection-unqualified");
      }
      messages++;
      const entry = reduceAtAnchor(event, anchorSeq);
      return {
        ...entry,
        bodyRetired: true,
        ...(event.kind !== "msg.imported"
          ? {}
          : { legacyArchive: buildLegacyArchiveMetadata(event, closes) }),
      };
    }
    if (wake) {
      if (
        event.seq === anchorSeq ||
        reduced.has(event.seq) ||
        codexWakeProof(event) !== undefined ||
        !isRetirableTransportEvent(event.kind)
      ) {
        throw new StoreError("checkpoint-reset-selection-unqualified");
      }
      wakes++;
      const retired = { ...event, payload: {} };
      return {
        event: retired,
        reducedDigest: sha256(canonicalJson(retired)),
        transportRetired: true,
      };
    }
    const prior = prefix?.entries[event.seq - 1];
    return prior?.legacyArchive === undefined || prior.bodyRetired === true
      ? (prior ?? { event })
      : { ...prior, bodyRetired: true };
  });
  if (messages !== messageIds.size || wakes !== wakeEventSequences.size) {
    throw new StoreError("checkpoint-reset-selection-unqualified");
  }

  const checkpoint: CompactionCheckpoint = {
    anchor,
    entries,
    generationReset: head,
    head,
    ...(previous === undefined ? {} : { predecessor: previous.selection }),
    registryRevision: scope.registryRevision,
    resetBoundary: true,
    schema: 4,
  };
  return { checkpoint, receipt: { digest: sha256(canonicalJson(checkpoint)), head } };
}
