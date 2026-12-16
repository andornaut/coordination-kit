import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { writeJsonDurable } from "../../core/files/durable.ts";
import { READ_ONLY_CLOCK, Store } from "../db.ts";
import type {
  CheckpointEntry,
  CheckpointHead,
  CheckpointSelection,
  CompactionCheckpoint,
} from "../files/compaction/checkpoint.ts";
import {
  ACTIVE,
  digest,
  type FileCheckpointSource,
  selectedFileCheckpoint,
  sourceHead,
  tailPath,
} from "../files/compaction/generationSource.ts";
import { fenceFileJournal, openFileJournal } from "../files/journal.ts";
import { ensure, GENESIS } from "../types.ts";

/** Stage a qualified schema 4 conversion in a new detached directory. */
export function stageCanonicalCheckpoint(
  directory: string,
  source: FileCheckpointSource,
  converted: { readonly entries: readonly CheckpointEntry[]; readonly head: CheckpointHead },
  registryRevision: number,
): CheckpointSelection {
  const destination = resolve(directory);
  const old = source.previous?.checkpoint;
  const before = sourceHead(source);
  const { entries, head } = converted;
  ensure(
    old?.schema === 4 &&
      old.generationReset !== undefined &&
      before.seq === head.seq &&
      entries.length === head.seq &&
      entries.at(-1)?.event.hash === head.hash &&
      Number.isSafeInteger(registryRevision) &&
      registryRevision > old.registryRevision,
    "conversion-checkpoint-source",
  );

  function boundary(sequence: number): CheckpointHead {
    if (sequence === 0) {
      return { hash: GENESIS, seq: 0 };
    }
    const event = entries[sequence - 1]?.event;
    ensure(event?.seq === sequence, "conversion-checkpoint-boundary");
    return { hash: event.hash, seq: sequence };
  }

  const checkpoint: CompactionCheckpoint = {
    anchor: boundary(old.anchor.seq),
    conversionSource: { digest: digest(source), head: before },
    entries,
    generationReset: boundary(old.generationReset.seq),
    head,
    registryRevision,
    schema: 4,
  };
  const selection: CheckpointSelection = { digest: digest(checkpoint), head, id: randomUUID() };
  const baseline = { head, keys: new Set(entries.map(({ event }) => event.key)) };
  mkdirSync(destination, { mode: 0o700 });
  openFileJournal(destination, baseline).withWriter(() => undefined);
  openFileJournal(tailPath(destination, selection), baseline).withWriter(() => undefined);
  const metadata = join(destination, "journal");
  writeJsonDurable(join(metadata, `checkpoint-${selection.id}.json`), checkpoint);
  fenceFileJournal(
    destination,
    selection,
    () => undefined,
    () => writeJsonDurable(join(metadata, ACTIVE), { ...selection, schema: 2 }),
    undefined,
    baseline,
    "require-clean",
  );
  const projection = selectedFileCheckpoint(destination, "inspect");
  ensure(projection !== undefined, "conversion-checkpoint-staging");
  const store = Store.openFileProjection(READ_ONLY_CLOCK, destination, {
    ...projection,
    records: () => [],
  });
  try {
    const actual = store.eventAt(head.seq);
    ensure(actual?.hash === head.hash, "conversion-checkpoint-readback");
  } finally {
    store.close();
  }
  return selection;
}
