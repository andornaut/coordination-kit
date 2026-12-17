import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { MEMORY, Store } from "../db.ts";
import { prepareGenerationResetCheckpoint } from "../files/compaction/generationResetCheckpoint.ts";
import { fileRecords } from "../files/records.ts";
import {
  landProjectTask,
  linkProjectReview,
  listProjectTasks,
  mergeProjectTask,
  type ProjectReviewPolicy,
  proposeProjectTask,
  readProjectTask,
  readyProjectTask,
  startProjectTask,
} from "./tasks.ts";

const MAINTAINER = { nativeId: "00000000-0000-4000-8000-000000000001", role: "maintainer" };
const OWNER = { nativeId: "00000000-0000-4000-8000-000000000002", role: "builder" };
const APPROVAL = { kind: "user-decision", ref: "conversation:fixture/decision-1" } as const;
const REVIEW_APPROVAL = { kind: "user-message", ref: "conversation:fixture/message-2" } as const;
const BASE = "a".repeat(40);
const FIRST = "b".repeat(40);
const SECOND = "c".repeat(40);
const MERGED = "d".repeat(40);
const EVIDENCE = "check:fixture/1";

function proposal(id: string, dependsOn: readonly string[] = []) {
  return { dependsOn, id, owner: OWNER.role, scope: "Implement the fixture", title: "Fixture" };
}

function candidate(headSha = FIRST, review: ProjectReviewPolicy = "chat") {
  return {
    baseSha: BASE,
    branch: "fixture/branch",
    evidence: EVIDENCE,
    headSha,
    policySha: "e".repeat(64),
    review,
    summary: "Exact candidate",
  };
}

function begin(store: Store, id: string): void {
  proposeProjectTask(store, MAINTAINER, proposal(id));
  startProjectTask(store, OWNER, id);
}

/** A historical approval event, as the removed approval writers appended it. */
function approved(store: Store, id: string, headSha?: string) {
  const kind = headSha === undefined ? "project-task.approved" : "project-task.review-approved";
  const approval = headSha === undefined ? APPROVAL : REVIEW_APPROVAL;
  store.append({
    actor: MAINTAINER,
    key: `${kind}:${id}${headSha === undefined ? "" : `:${headSha}`}`,
    kind,
    payload: { approval, id, owner: OWNER.role, ...(headSha === undefined ? {} : { headSha }) },
  });
  return readProjectTask(store.index, id)!;
}

describe("standalone project tasks", () => {
  let store: Store;
  beforeEach(() => {
    store = Store.open(TEST_CLOCK, MEMORY);
  });
  afterEach(() => store.close());

  it("replays a historical approval and enforces dependencies independently of recorder attribution", () => {
    proposeProjectTask(store, MAINTAINER, proposal("first"));
    expect(() =>
      proposeProjectTask(store, { nativeId: null, role: null }, proposal("unattributed")),
    ).toThrow("invalid-project-task-actor");
    expect(() => proposeProjectTask(store, MAINTAINER, proposal("cycle", ["cycle"]))).toThrow(
      "invalid-project-task-dependency",
    );
    const input = proposal("second", ["first"]);
    expect(proposeProjectTask(store, MAINTAINER, input).task.state).toBe("proposed");
    expect(proposeProjectTask(store, MAINTAINER, input).duplicate).toBe(true);
    expect(() =>
      proposeProjectTask(store, MAINTAINER, { ...input, scope: "Changed scope" }),
    ).toThrow("project-task-id-conflict");
    expect(approved(store, "second")).toMatchObject({
      approval: { ...APPROVAL, actor: MAINTAINER },
      state: "approved",
    });
    expect(() => startProjectTask(store, OWNER, "second")).toThrow(
      "project-task-dependency-unlanded",
    );
    expect(startProjectTask(store, OWNER, "first").task).toMatchObject({
      approval: null,
      start: { actor: OWNER },
      state: "in-progress",
    });
    expect(startProjectTask(store, OWNER, "first").duplicate).toBe(true);
    readyProjectTask(store, OWNER, "first", candidate(FIRST, "off"));
    mergeProjectTask(store, OWNER, "first", FIRST, MERGED);
    landProjectTask(store, MAINTAINER, "first", FIRST, MERGED, EVIDENCE);
    expect(startProjectTask(store, MAINTAINER, "second").task).toMatchObject({
      owner: OWNER.role,
      start: { actor: MAINTAINER },
      state: "in-progress",
    });
    expect(listProjectTasks(store.index).map(({ id }) => id)).toEqual(["first", "second"]);
  });

  it("requires a historical chat approval for the exact candidate and clears it on revision", () => {
    begin(store, "change");
    expect(() =>
      readyProjectTask(store, OWNER, "change", { ...candidate(), policySha: "short" }),
    ).toThrow("invalid-project-policy-sha");
    readyProjectTask(store, OWNER, "change", candidate());
    expect(readyProjectTask(store, OWNER, "change", candidate()).duplicate).toBe(true);
    expect(() =>
      readyProjectTask(store, OWNER, "change", { ...candidate(), policySha: "f".repeat(64) }),
    ).toThrow("project-candidate-conflict");
    expect(() => mergeProjectTask(store, OWNER, "change", FIRST, MERGED)).toThrow(
      "project-review-not-approved",
    );
    approved(store, "change", FIRST);
    mergeProjectTask(store, OWNER, "change", FIRST, MERGED);
    expect(readyProjectTask(store, OWNER, "change", candidate(SECOND)).task).toMatchObject({
      candidate: { headSha: SECOND },
      mergedSha: null,
      reviewApproval: null,
      reviewRequest: null,
      state: "ready",
    });
    expect(() => landProjectTask(store, OWNER, "change", FIRST, MERGED, EVIDENCE)).toThrow(
      "project-candidate-stale",
    );
    expect(() => mergeProjectTask(store, OWNER, "change", SECOND, MERGED)).toThrow(
      "project-review-not-approved",
    );
    approved(store, "change", SECOND);
    mergeProjectTask(store, OWNER, "change", SECOND, MERGED);
    expect(() => landProjectTask(store, OWNER, "change", SECOND, BASE, EVIDENCE)).toThrow(
      "project-merge-stale",
    );
    const landed = landProjectTask(store, OWNER, "change", SECOND, MERGED, EVIDENCE).task;
    expect(landed).toMatchObject({ landingEvidence: EVIDENCE, state: "landed" });
    expect(landProjectTask(store, OWNER, "change", SECOND, MERGED, EVIDENCE).duplicate).toBe(true);
    const before = store.verify();
    store.rebuild();
    expect(store.verify()).toEqual(before);
    expect(readProjectTask(store.index, "change")).toEqual(landed);
  });

  it("requires a linked PR for a forge-verified merge and invalidates its link on revision", () => {
    begin(store, "change");
    readyProjectTask(store, OWNER, "change", candidate(FIRST, "pr"));
    const link = { number: 7, url: "https://example.invalid/project/pull/7" };
    expect(() => mergeProjectTask(store, OWNER, "change", FIRST, MERGED)).toThrow(
      "project-review-not-linked",
    );
    const linked = linkProjectReview(store, OWNER, "change", FIRST, link);
    expect(linked.task.reviewRequest).toMatchObject({ ...link, headSha: FIRST });
    expect(linkProjectReview(store, OWNER, "change", FIRST, link).duplicate).toBe(true);
    expect(mergeProjectTask(store, MAINTAINER, "change", FIRST, MERGED).task.state).toBe("merged");
    expect(
      readyProjectTask(store, OWNER, "change", candidate(SECOND, "pr")).task.reviewRequest,
    ).toBeNull();
  });

  it("starts a distinct same-head review attempt even when the previous check policy returns", () => {
    begin(store, "change");
    const policyA = { ...candidate(), targetPolicySha: "f".repeat(64) };
    const policyB = { ...policyA, policySha: "1".repeat(64) };
    const initial = readyProjectTask(store, OWNER, "change", policyA).task;
    approved(store, "change", FIRST);
    expect(() => readyProjectTask(store, OWNER, "change", policyB)).toThrow(
      "project-candidate-conflict",
    );
    expect(() =>
      readyProjectTask(store, OWNER, "change", { ...policyB, baseSha: SECOND }, true),
    ).toThrow("project-candidate-conflict");
    expect(() =>
      readyProjectTask(store, OWNER, "change", { ...policyB, branch: "changed/branch" }, true),
    ).toThrow("project-candidate-conflict");
    expect(() =>
      readyProjectTask(store, OWNER, "change", { ...policyB, headSha: SECOND }, true),
    ).toThrow("project-policy-refresh-head-mismatch");
    expect(() =>
      readyProjectTask(store, OWNER, "change", { ...policyB, targetPolicySha: "short" }, true),
    ).toThrow("invalid-project-target-policy-sha");

    const refreshed = readyProjectTask(store, MAINTAINER, "change", policyB, true).task;
    expect(refreshed).toMatchObject({
      candidate: policyB,
      requiresRevisionApproval: true,
      reviewApproval: null,
      reviewRequest: null,
      state: "ready",
    });
    expect(refreshed.candidateRevision).not.toEqual(initial.candidateRevision);
    expect(readyProjectTask(store, OWNER, "change", policyB, true).duplicate).toBe(true);
    expect(() => mergeProjectTask(store, OWNER, "change", FIRST, MERGED)).toThrow(
      "project-review-not-approved",
    );
    store.rebuild();
    expect(readProjectTask(store.index, "change")).toEqual(refreshed);
  });

  it("allows a new PR link after an explicit same-head policy refresh", () => {
    begin(store, "change");
    const original = candidate(FIRST, "pr");
    readyProjectTask(store, OWNER, "change", original);
    const previous = linkProjectReview(store, OWNER, "change", FIRST, {
      number: 7,
      url: "https://example.invalid/project/pull/7",
    });
    const changed = readyProjectTask(
      store,
      OWNER,
      "change",
      { ...original, policySha: "1".repeat(64) },
      true,
    ).task;
    expect(changed.reviewRequest).toBeNull();
    expect(() => mergeProjectTask(store, OWNER, "change", FIRST, MERGED)).toThrow(
      "project-review-not-linked",
    );
    const current = linkProjectReview(store, OWNER, "change", FIRST, {
      number: 8,
      url: "https://example.invalid/project/pull/8",
    });
    expect(current.task.reviewRequest).toMatchObject({
      candidateRevision: changed.candidateRevision,
      number: 8,
    });
    expect(previous.task.reviewRequest?.candidateRevision).not.toEqual(
      current.task.reviewRequest?.candidateRevision,
    );
    mergeProjectTask(store, OWNER, "change", FIRST, MERGED);
    expect(landProjectTask(store, OWNER, "change", FIRST, MERGED, EVIDENCE).task.state).toBe(
      "landed",
    );
  });

  it("replays candidate and review revisions from journal events without revision fields", () => {
    begin(store, "change");
    readyProjectTask(store, OWNER, "change", candidate());
    const expected = approved(store, "change", FIRST);
    const journal = store.events();
    expect(journal.find(({ kind }) => kind === "project-task.ready")?.payload).not.toHaveProperty(
      "candidateRevision",
    );
    expect(journal.at(-1)?.payload).not.toHaveProperty("candidateRevision");

    store.rebuild();

    expect(store.events()).toEqual(journal);
    expect(readProjectTask(store.index, "change")).toEqual(expected);
    expect(readyProjectTask(store, OWNER, "change", candidate()).duplicate).toBe(true);
    expect(mergeProjectTask(store, OWNER, "change", FIRST, MERGED).task.state).toBe("merged");
  });

  it("projects role-owned records and restores task events unchanged through a checkpoint", () => {
    begin(store, "change");
    readyProjectTask(store, OWNER, "change", candidate(FIRST, "off"));
    mergeProjectTask(store, OWNER, "change", FIRST, MERGED);
    landProjectTask(store, OWNER, "change", FIRST, MERGED, EVIDENCE);
    const canonical = store.events();
    const registeredRoles = new Set([MAINTAINER.role, OWNER.role]);
    expect(fileRecords(canonical, { registeredRoles }).map(({ path }) => path)).toEqual(
      canonical.map(({ seq }) => `roles/${OWNER.role}/project-tasks/change/${seq}.json`),
    );
    const { checkpoint, receipt } = prepareGenerationResetCheckpoint(canonical, {
      head: store.head(),
      messageIds: new Set(),
      registryRevision: 1,
      wakeEventSequences: new Set(),
    });
    expect(checkpoint.entries).toEqual(canonical.map((event) => ({ event })));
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
  });
});
