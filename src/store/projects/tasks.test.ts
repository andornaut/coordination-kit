import { expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { MEMORY, Store } from "../db.ts";
import { prepareGenerationResetCheckpoint } from "../files/compaction/generationResetCheckpoint.ts";
import { fileRecords } from "../files/records.ts";
import { listProjectTasks, readProjectTask } from "./tasks.ts";
import { propose, recordProposal } from "./testProposals.ts";

const OWNER = { nativeId: "00000000-0000-4000-8000-000000000002", role: "builder" };
const FIRST = "b".repeat(40);
const MERGED = "d".repeat(40);
const CANDIDATE = {
  baseSha: "a".repeat(40),
  branch: "fixture/branch",
  evidence: "check:fixture/1",
  headSha: FIRST,
  policySha: "e".repeat(64),
  review: "pr",
  summary: "Exact candidate",
};

it("replays a proposal's history read only and restores it through a checkpoint", () => {
  const store = Store.open(TEST_CLOCK, MEMORY);
  try {
    const item = { id: "change", owner: OWNER.role };
    propose(store, OWNER, { id: "change" });
    recordProposal(store, OWNER, "started", item);
    recordProposal(store, OWNER, "ready", item, { candidate: CANDIDATE }, `:${FIRST}`);
    // Pull request links replay without a projected field.
    const link = { headSha: FIRST, number: 8, url: "https://forge.example.invalid/pull/8" };
    recordProposal(store, OWNER, "review-linked", item, link, `:${FIRST}`);
    recordProposal(
      store,
      OWNER,
      "merged",
      item,
      { headSha: FIRST, landedSha: MERGED },
      `:${FIRST}`,
    );
    const landed = { evidence: "ci:fixture", headSha: FIRST, landedSha: MERGED };
    recordProposal(store, OWNER, "landed", item, landed, `:${FIRST}`);
    expect(listProjectTasks(store.index)).toEqual([
      expect.objectContaining({
        app: "sample",
        candidate: CANDIDATE,
        id: "change",
        landingEvidence: "ci:fixture",
        mergedSha: MERGED,
        state: "landed",
      }),
    ]);
    expect(readProjectTask(store.index, "change")).not.toHaveProperty("reviewRequest");

    const canonical = store.events();
    const registeredRoles = new Set([OWNER.role]);
    expect(fileRecords(canonical, { registeredRoles }).map(({ path }) => path)).toEqual(
      canonical.map(({ seq }) => `roles/${OWNER.role}/project-tasks/change/${seq}.json`),
    );
    const { checkpoint, receipt } = prepareGenerationResetCheckpoint(canonical, {
      head: store.head(),
      messageIds: new Set(),
      registryRevision: 1,
      wakeEventSequences: new Set(),
    });
    const restored = Store.openFileProjection(TEST_CLOCK, MEMORY, {
      checkpoint: { receipt, value: checkpoint },
      journal: {
        events: () => [],
        withWriter: () => {
          throw new Error("unexpected write");
        },
      },
      records: () => [],
    });
    try {
      expect(readProjectTask(restored.index, "change")).toEqual(
        readProjectTask(store.index, "change"),
      );
      expect(restored.verify()).toEqual(store.verify());
    } finally {
      restored.close();
    }
  } finally {
    store.close();
  }
});
