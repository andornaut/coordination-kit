import { type Layout, projectApp } from "../../core/configuration/layout.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import type { Registry } from "../../registry/schema.ts";
import { readRegistry } from "../../registry/store.ts";
import { latestStoreReview, payloadText } from "../eventCodec.ts";
import type { FileProjection } from "../fileProjection.ts";
import { ensure } from "../types.ts";
import {
  assertCurrentJournal,
  readRegular,
  selectedFileCheckpoint,
} from "./compaction/generationSource.ts";
import { openFileJournal } from "./journal.ts";
import { fileRecords } from "./records.ts";
import { verifiedWorkerForEvent } from "./workerProof.ts";

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function fileLayoutProjection(
  layout: Layout,
  target: string,
  checkBinding: () => void,
  mode?: "inspect",
): FileProjection {
  // A pending cutover can precede the journal fence after a crash.
  function assertLegacy() {
    const registry = readRegular(layout.registryFile);
    ensure(!isRecord(registry) || registry.schema !== 2, "cutover-reader-required");
  }
  assertLegacy();
  const projection = selectedFileCheckpoint(target, mode, checkBinding) ?? {
    assertCurrent: () => assertCurrentJournal(target),
    journal: openFileJournal(target, undefined, mode, checkBinding),
  };
  return {
    ...projection,
    assertCurrent() {
      checkBinding();
      assertLegacy();
      projection.assertCurrent?.();
    },
    records: recordWriter(layout, () => {
      checkBinding();
      return readRegistry(layout);
    }),
  };
}

export function recordWriter(
  layout: Layout,
  registryForWrite: () => Registry,
  afterReviewSeq = 0,
): FileProjection["records"] {
  return (index, throughSeq, events, history) => {
    const registry = registryForWrite();
    const review = latestStoreReview(history, throughSeq);
    let workOwners: Map<string, string | null> | undefined;
    function priorRow(table: string, id: string, sequence: string) {
      const row = index.get(table, [id]);
      const position = row?.[sequence];
      return typeof position === "number" && position <= throughSeq ? row : undefined;
    }
    return fileRecords(events, {
      holdOwner: (id) => text(priorRow("holds", id, "set_seq")?.role),
      messageOwner: (id) => {
        const row = priorRow("messages", id, "sent_seq");
        return row === undefined
          ? null
          : { recipient: text(row.to_role), sender: text(row.from_role) };
      },
      ...(projectApp(layout) === null
        ? {}
        : { projectRoles: new Set(layout.config.apps[projectApp(layout)!]!.roles) }),
      questionOwner: (id) => text(priorRow("questions", id, "opened_seq")?.role),
      registeredRoles: new Set(Object.keys(registry.roles)),
      requestOwner: (id) => text(priorRow("requests", id, "imported_seq")?.owner),
      verifiedWorker: (event, parentRole) =>
        verifiedWorkerForEvent(
          registry,
          review && review.seq > afterReviewSeq ? review : undefined,
          event,
          parentRole,
        ),
      workOwner: (repository, id) => {
        if (workOwners === undefined) {
          workOwners = new Map();
          for (const { payload, seq } of history.events({ kinds: ["work.started"] })) {
            if (seq <= throughSeq) {
              const key = JSON.stringify([payload.repository, payload.id]);
              workOwners.set(key, payloadText(payload, "owner"));
            }
          }
        }
        return workOwners.get(JSON.stringify([repository, id])) ?? null;
      },
    });
  };
}
