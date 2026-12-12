import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { loadLayout } from "../core/configuration/layout.ts";
import { TEST_CLOCK, TEST_HOST } from "../core/testFixtures.ts";
import { readRegistry } from "../registry/store.ts";
import type { StoreGeneration } from "../store/context.ts";
import { MEMORY, READ_ONLY_CLOCK, Store } from "../store/db.ts";
import { setPolicyHold } from "../store/decisions/policyHolds.ts";
import {
  numberRecordedAnswer,
  openQuestion,
  recordQuestionAnswer,
} from "../store/decisions/questions.ts";
import {
  storeDecisionList,
  storeHoldList,
  storePendingQuestionOwner,
  storeQuestionAnswer,
  storeQuestionList,
} from "../store/decisions/questionService.ts";
import { identityLookup } from "../store/roleIdentity.ts";
import { blockWork, recordEvidence, startWork } from "../store/work-records/work.ts";
import { unrecordedDecisions, workHistoryOf, workShow, workStart } from "./live.ts";
import { GAME, IDS, live, liveFixture, ROLES, workFile } from "./testLive.ts";

const PUBLIC_ROLE = "workspace-operator";
const SHA = "0123456789abcdef0123456789abcdef01234567";

it("reuses an inspected lifecycle snapshot across repository and coordinator roots", async () => {
  const item = { id: "sg-0001", repository: GAME };
  const workspaceItem = { id: "gc-0001", repository: ROLES.coordinator };
  const fixture = liveFixture({
    coordinator: {
      [workspaceItem.id]: workFile(workspaceItem.id, "Workspace work", "approved"),
    },
    game: { [item.id]: workFile(item.id, "App work", "approved") },
  });
  const file = join(fixture.root, "docs/work", `${workspaceItem.id}.md`);
  const source = Store.open(TEST_CLOCK, MEMORY);
  try {
    const layout = loadLayout(fixture.root);
    const registry = readRegistry(layout);
    const identity = identityLookup(layout, registry, ROLES.coordinator, PUBLIC_ROLE);
    const owner = { nativeId: IDS.coordinator, role: ROLES.coordinator };
    const tech = { nativeId: IDS.tech, role: ROLES.tech };
    const evidence = `artifact:${ROLES.coordinator}/receipt.json`;
    startWork(source, owner, { owner: owner.role, parent: null, ref: workspaceItem });
    recordEvidence(source, owner, {
      evidenceRef: evidence,
      ref: workspaceItem,
      sha: SHA,
      stage: "implemented",
    });
    startWork(source, tech, { owner: tech.role, parent: null, ref: item });
    blockWork(source, tech, { owner: owner.role, reason: evidence, ref: item });
    openQuestion(source, owner, {
      codex: { dependsOn: [item], thread: IDS.coordinator },
      id: "q-pending",
      title: evidence,
      work: workspaceItem.id,
    });
    openQuestion(source, owner, {
      id: "q-answered",
      title: "Approved decision",
      work: workspaceItem.id,
    });
    recordQuestionAnswer(TEST_HOST, source, owner, "q-answered", {
      by: owner.role,
      text: evidence,
    });
    numberRecordedAnswer(source, owner, "q-answered", []);
    setPolicyHold(source, { layout, registry }, owner, {
      approval: evidence,
      id: "policy-independent",
      reason: evidence,
      scope: `role:${owner.role}`,
    });
    const store = Store.fromEvents(READ_ONLY_CLOCK, source.events());
    try {
      const head = store.head();
      let stale = false;
      const assertSnapshot = () => {
        if (stale) {
          throw new Error("snapshot changed");
        }
      };
      const generation: StoreGeneration = {
        assertSnapshot,
        audit: {
          admissionSha256: SHA,
          approvalSha256: SHA,
          drainSha256: SHA,
          epoch: IDS.coordinator,
          mappingSha256: SHA,
          registryRevision: registry.revision,
          schema: 1,
          selectorSha256: SHA,
          sourceHead: head,
        },
        dispositionDecision: undefined,
        identity,
        layout,
        publish: (output) => output(),
        readRegistry: () => registry,
        selectHarness() {
          throw new Error("read-only fixture");
        },
        selectedAt: () => undefined,
        selection: {} as StoreGeneration["selection"],
        store,
        writable: false,
      };
      const context = {
        ...live(fixture, IDS.coordinator),
        generation,
        layout,
        hostname: TEST_HOST,
      };
      rmSync(layout.registryFile);

      expect(workShow(context, { id: item.id, worktree: fixture.game })).toMatchObject({
        owner: ROLES.tech,
        pendingQuestions: ["q-pending"],
        record: { block: { owner: PUBLIC_ROLE, reason: evidence } },
        repository: GAME,
      });
      const input = { id: workspaceItem.id, worktree: fixture.root };
      expect(workShow(context, input)).toMatchObject({
        holds: [{ owner: PUBLIC_ROLE, policy: { approval: evidence, issuer: PUBLIC_ROLE } }],
        owner: PUBLIC_ROLE,
        record: { evidence: [{ actor: PUBLIC_ROLE, ref: evidence, sha: SHA }], owner: PUBLIC_ROLE },
        repository: ROLES.coordinator,
      });
      expect(workHistoryOf(context, input).events).toMatchObject([
        { actor: PUBLIC_ROLE, kind: "work.started", payload: { owner: PUBLIC_ROLE } },
        { actor: PUBLIC_ROLE, kind: "work.evidence", payload: { ref: evidence, sha: SHA } },
      ]);

      expect(await storePendingQuestionOwner(context, "q-pending")).toBe(PUBLIC_ROLE);
      expect(await storeQuestionList(context, { role: PUBLIC_ROLE })).toMatchObject({
        questions: [
          { id: "q-pending", role: PUBLIC_ROLE, title: evidence },
          { answer: { by: PUBLIC_ROLE, text: evidence }, id: "q-answered", role: PUBLIC_ROLE },
        ],
      });
      expect(await storeHoldList(context, { role: PUBLIC_ROLE })).toMatchObject({
        holds: [
          { policy: { approval: evidence }, role: PUBLIC_ROLE, scope: `role:${PUBLIC_ROLE}` },
        ],
      });
      expect(
        await storeDecisionList(context, { role: PUBLIC_ROLE, work: workspaceItem.id }),
      ).toMatchObject({
        decisions: [{ by: PUBLIC_ROLE, id: "gc-0001/D1", role: PUBLIC_ROLE, text: evidence }],
      });
      expect(unrecordedDecisions(context, fixture.root)).toEqual([
        { decision: "gc-0001/D1", path: "docs/work/gc-0001.md" },
      ]);
      const original = readFileSync(file, "utf8");
      await expect(
        storeQuestionAnswer(context, {}, "q-pending", { text: "Would close" }),
      ).rejects.toMatchObject({ code: "cutover-command-unsupported" });
      expect(readFileSync(file, "utf8")).toBe(original);
      expect(() => workStart(context, {}, input)).toThrow("cutover-command-unsupported");
      expect(() => workShow({ ...context, coordinatorRoot: fixture.game }, input)).toThrow(
        "cutover-root",
      );
      const overtaken = {
        ...context,
        holds: () => {
          stale = true;
          return [];
        },
      };
      expect(() => workShow(overtaken, input)).toThrow("snapshot changed");
      expect(store.head()).toEqual(head);
    } finally {
      store.close();
    }
  } finally {
    source.close();
    rmSync(fixture.base, { force: true, recursive: true });
  }
});
