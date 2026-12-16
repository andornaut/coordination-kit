import { linkSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { eventHash, sha256 } from "../../eventCodec.ts";
import { GENESIS, type StoredEvent } from "../../types.ts";
import { evidenceKey } from "../../work-records/work.ts";
import { qualifyClosedHistory } from "./closedHistory.ts";
import { readClosedHistoryCohort, verifyClosedHistoryCohort } from "./closedHistoryCohort.ts";

const OWNER = "sample-app/tech";
const SENDER = "sample-kit";
const ID = "00000000-0000-4000-8000-000000000001";
const WORKER = "00000000-0000-4000-8000-000000000002";
const BODY = "Synthetic body.";
const BODY_SHA = sha256(BODY);
const AT = "2026-11-20T00:00:00.000Z";

function fixture(legacy?: StoredEvent["payload"]) {
  const events: StoredEvent[] = [];
  function append(
    kind: string,
    role: string,
    payload: StoredEvent["payload"],
    bound = false,
    key?: string,
  ) {
    const seq = events.length + 1;
    const event = {
      actor: { nativeId: bound ? WORKER : null, role },
      at: AT,
      key: key ?? `${kind}:${bound ? String(payload.id) : String(seq)}`,
      kind,
      payload,
      prevHash: events.at(-1)?.hash ?? GENESIS,
      seq,
    };
    events.push({ ...event, hash: eventHash(event) });
  }
  if (legacy === undefined) {
    append("msg.sent", SENDER, { body: BODY, bodySha256: BODY_SHA, id: ID, to: OWNER });
    append("msg.closed", OWNER, { id: ID, state: "handled" });
  } else {
    append("msg.imported", SENDER, {
      body: BODY,
      bodySha256: BODY_SHA,
      id: ID,
      links: [{ kind: "worker-target", ref: WORKER }],
      state: "superseded",
      to: OWNER,
      ...legacy,
    });
  }
  const { hash, seq } = events.at(-1)!;
  const record = {
    count: 1,
    head: { hash, seq },
    originals: [
      {
        bodySha256: events[0]!.payload.bodySha256,
        closeSeq: seq,
        disposition: legacy === undefined ? "handled" : "superseded",
        id: ID,
        ...(legacy === undefined ? {} : { legacyWorkerTarget: WORKER }),
        originalSeq: 1,
        owner: OWNER,
      },
    ],
    registryRevision: 17,
    schema: 1,
    state: "requested-cohort-not-activation-evidence",
    window: 100,
  };
  const directory = mkdtempSync(join(tmpdir(), "closed-cohort-"));
  const path = join(directory, "cohort.json");
  function save(data: unknown = record) {
    const bytes = `${JSON.stringify(data, null, 2)}\n`;
    writeFileSync(path, bytes);
    return sha256(bytes);
  }
  return { append, directory, events, path, record, save };
}

describe("closed history cohort evidence", () => {
  it("qualifies only an exact resolved work-block citation and keeps independent references", () => {
    const { append, events, path, record, save } = fixture();
    const work = { id: "sa-0001", repository: "sample-app" };
    const body = "Checked application changes.";
    const bodySha256 = sha256(body);
    const receipt = "evidence:original-receipt";
    append(
      "msg.sent",
      SENDER,
      { body, bodySha256, from: SENDER, id: WORKER, intent: "queue", links: [], to: OWNER },
      true,
    );
    append(
      "inbox.read",
      OWNER,
      { delivered: [WORKER], role: OWNER },
      true,
      `inbox.read:${OWNER}:3`,
    );
    append(
      "msg.closed",
      OWNER,
      { evidence: [receipt], id: WORKER, state: "handled", work: work.id },
      true,
    );
    append(
      "work.blocked",
      OWNER,
      { ...work, reason: `Waiting after message:${WORKER}` },
      true,
      "work.blocked:sample-app:sa-0001:1",
    );
    append("work.unblocked", OWNER, work, true, "work.unblocked:sample-app:sa-0001:6");
    const sha = "a".repeat(40);
    append(
      "bus.event",
      "delivery-kit",
      {
        appId: work.repository,
        id: GENESIS,
        kind: "deploy",
        sha,
        status: "ok",
        type: "deploy_success",
      },
      false,
      `bus.event:${GENESIS}`,
    );
    const evidence = {
      ref: work,
      stage: "deployed",
      sha,
      evidenceRef: "evidence:deployment",
    } as const;
    append(
      "work.evidence",
      OWNER,
      { ...work, stage: evidence.stage, ref: evidence.evidenceRef, sha },
      true,
      evidenceKey(evidence),
    );
    append(
      "work.finished",
      OWNER,
      { ...work, owner: OWNER },
      true,
      "work.finished:sample-app:sa-0001",
    );
    const archiveWorkCitation = {
      deploymentSha256: sha256("deployment receipt"),
      deploySeq: 8,
      deployedSeq: 9,
      field: "work.blocked.reason",
      finishSeq: 10,
      replacementRef: receipt,
      replacementSha256: sha256("original receipt"),
      resolutionSeq: 7,
      seq: 6,
    };
    const request = {
      ...record,
      archiveWorkChain: true,
      head: { hash: events[9]!.hash, seq: 10 },
      legacyArchive: true,
      originals: [
        {
          archiveWorkCitation,
          bodySha256,
          closeSeq: 5,
          disposition: "handled",
          id: WORKER,
          originalSeq: 3,
          owner: OWNER,
        },
      ],
      window: 0,
    };
    const cohort = readClosedHistoryCohort(path, save(request));
    const plan = () =>
      qualifyClosedHistory(
        { previous: undefined, tail: { events, records: [] } },
        {
          legacyArchiveMessageIds: new Set([WORKER]),
          messageWindow: 0,
          registeredGames: new Set([work.repository]),
          registeredRoles: new Set([OWNER, SENDER]),
          registryRevision: 17,
        },
        events[0]!,
        verifyClosedHistoryCohort(cohort, events, 17),
      );
    expect(plan().selected).toEqual([WORKER]);
    const unrelated = {
      ...request,
      originals: [
        {
          ...request.originals[0]!,
          archiveWorkCitation: { ...archiveWorkCitation, replacementRef: "evidence:unrelated" },
        },
      ],
    };
    expect(() =>
      verifyClosedHistoryCohort(readClosedHistoryCohort(path, save(unrelated)), events, 17),
    ).toThrow("closed-history-cohort-entry-mismatch");
    append("recovery.reconciled", OWNER, { ref: `message:${WORKER}` }, true);
    expect(plan().excluded).toEqual([
      { id: WORKER, reason: "canonical-message-reference", seq: 3 },
    ]);
    append("work.started", OWNER, work, true);
    expect(plan).toThrow("closed-history-cohort-entry-mismatch");
  });

  it("binds the recipient-attested decline before the terminal close", () => {
    const { append, events, path, record, save } = fixture({
      from: SENDER,
      legacy: { source: "transport", state: "retained" },
      links: [],
      state: "retained",
    });
    const promptId = `q-msg-${sha256(`${ID}:${BODY_SHA}`)}`;
    const metadata = { bodySha256: BODY_SHA, id: ID, promptId };
    append(
      "msg.decision",
      OWNER,
      { ...metadata, promptRef: "evidence:prompt", status: "pending" },
      true,
      `msg.decision.prompt:${ID}`,
    );
    append(
      "msg.decision",
      OWNER,
      { ...metadata, status: "declined", userReply: "evidence:reply" },
      true,
      `msg.decision.answer:${ID}`,
    );
    append("msg.closed", OWNER, { id: ID, state: "handled" }, true);
    const { hash, seq } = events.at(-1)!;
    const archiveDecline = { promptSeq: 2, replySeq: 3 };
    const original = {
      archiveDecline,
      bodySha256: BODY_SHA,
      closeSeq: seq,
      disposition: "handled",
      id: ID,
      originalSeq: 1,
      owner: OWNER,
    };
    const proposal = { ...record, head: { hash, seq }, legacyArchive: true, originals: [original] };
    const cohort = readClosedHistoryCohort(path, save(proposal));
    expect(verifyClosedHistoryCohort(cohort, events, 17)).toEqual(
      new Map([[ID, { archiveDecline, legacyArchive: true }]]),
    );
    const answer = events[2]!;
    const replaced = [
      { payload: { ...answer.payload, status: "approved" } },
      { payload: { ...answer.payload, bodySha256: GENESIS } },
      { actor: { ...answer.actor, role: SENDER } },
    ];
    for (const replacement of replaced) {
      const changed = [...events];
      changed[2] = { ...answer, ...replacement };
      expect(() => verifyClosedHistoryCohort(cohort, changed, 17)).toThrow(
        "closed-history-cohort-entry-mismatch",
      );
    }
  });

  it("verifies the exact position and requires a newer observation without the original", () => {
    const { append, events, path, record, save } = fixture({
      legacy: { source: "transport", state: "handled" },
      links: [],
      state: "handled",
    });
    const review = (slot: number, open: string[]) =>
      append(
        "review.brief",
        "delivery-kit",
        { appId: "sample-app", open, result: { status: "delivered" }, slot },
        false,
        `review.brief:sample-app:${slot}`,
      );
    review(1, [WORKER, ID]);
    review(2, [WORKER]);
    const { hash, seq } = events.at(-1)!;
    const original = {
      archiveReviewOpen: [{ index: 1, seq: 2 }],
      bodySha256: BODY_SHA,
      closeSeq: 1,
      disposition: "handled",
      id: ID,
      originalSeq: 1,
      owner: OWNER,
    };
    const proposal = { ...record, head: { hash, seq }, legacyArchive: true, originals: [original] };
    const cohort = readClosedHistoryCohort(path, save(proposal));
    expect(verifyClosedHistoryCohort(cohort, events, 17)).toEqual(
      new Map([[ID, { archiveReviewOpen: original.archiveReviewOpen, legacyArchive: true }]]),
    );
    const wrongPosition = {
      ...proposal,
      originals: [{ ...original, archiveReviewOpen: [{ index: 0, seq: 2 }] }],
    };
    expect(() =>
      verifyClosedHistoryCohort(readClosedHistoryCohort(path, save(wrongPosition)), events, 17),
    ).toThrow("closed-history-cohort-entry-mismatch");
    review(3, [ID]);
    expect(() => verifyClosedHistoryCohort(cohort, events, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
  });

  it("accepts an exact parent route receipt for a legacy archive without claiming a worker close", () => {
    const { append, events, path, record, save } = fixture({
      legacy: { source: "transport", state: "handled" },
      state: "handled",
    });
    const parentReceiptId = "00000000-0000-4000-8000-000000000003";
    const evidence = "artifact:synthetic-routes";
    append(
      "msg.sent",
      OWNER,
      {
        body: BODY,
        bodySha256: BODY_SHA,
        from: OWNER,
        id: parentReceiptId,
        links: [{ kind: "evidence", ref: evidence }],
        to: SENDER,
      },
      true,
    );
    const { hash, seq } = events.at(-1)!;
    const archiveWorkerRoute = {
      evidence,
      evidenceSha256: sha256("Audited parent evidence"),
      parentReceiptId,
      parentReceiptSeq: seq,
      target: WORKER,
    };
    const original = {
      archiveWorkerRoute,
      bodySha256: BODY_SHA,
      closeSeq: 1,
      disposition: "handled",
      id: ID,
      originalSeq: 1,
      owner: OWNER,
    };
    const proposal = {
      ...record,
      head: { hash, seq },
      legacyArchive: true,
      originals: [original],
    };
    const cohort = readClosedHistoryCohort(path, save(proposal));
    expect(verifyClosedHistoryCohort(cohort, events, 17)).toEqual(
      new Map([[ID, { legacyArchive: true, legacyWorkerTarget: WORKER }]]),
    );
    for (const patch of [{ evidence: "artifact:other" }, { target: parentReceiptId }]) {
      const forged = { ...original, archiveWorkerRoute: { ...archiveWorkerRoute, ...patch } };
      const audited = readClosedHistoryCohort(path, save({ ...proposal, originals: [forged] }));
      expect(() => verifyClosedHistoryCohort(audited, events, 17)).toThrow(
        "closed-history-cohort-entry-mismatch",
      );
    }
    const wrongRole = [...events];
    wrongRole[1] = { ...wrongRole[1]!, actor: { nativeId: WORKER, role: SENDER } };
    expect(() => verifyClosedHistoryCohort(cohort, wrongRole, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
    expect(() =>
      readClosedHistoryCohort(path, save({ ...proposal, legacyArchive: false })),
    ).toThrow("closed-history-cohort-invalid");
  });

  it("qualifies an attested handled duplicate while refusing a new structured reference", () => {
    const { append, events, path, record, save } = fixture();
    const survivorId = "00000000-0000-4000-8000-000000000003";
    const duplicateId = "00000000-0000-4000-8000-000000000004";
    const recipientReceiptId = "00000000-0000-4000-8000-000000000005";
    const body = "Synthetic work is complete.";
    const imported = {
      body,
      bodySha256: sha256(body),
      evidence: ["release:synthetic"],
      from: OWNER,
      intent: "unblock",
      legacy: { source: "transport", state: "handled" },
      state: "handled",
      to: OWNER,
      unconfirmed: false,
    };
    append(
      "msg.imported",
      SENDER,
      {
        ...imported,
        id: survivorId,
        links: [{ kind: "worker-target", ref: WORKER }],
      },
      true,
    );
    append("msg.imported", SENDER, { ...imported, id: duplicateId, links: [] }, true);
    const receiptBody = `Reviewed duplicate ${duplicateId} against ${survivorId}.`;
    append(
      "msg.sent",
      OWNER,
      {
        body: receiptBody,
        bodySha256: sha256(receiptBody),
        from: OWNER,
        id: recipientReceiptId,
        links: [{ kind: "evidence", ref: "artifact:synthetic" }],
        to: SENDER,
      },
      true,
    );
    const { hash, seq } = events.at(-1)!;
    const legacyHandledDuplicate = { recipientReceiptId, survivorId, survivorSeq: 3 };
    const original = {
      bodySha256: imported.bodySha256,
      closeSeq: 4,
      disposition: "handled",
      id: duplicateId,
      legacyHandledDuplicate,
      originalSeq: 4,
      owner: OWNER,
    };
    const proposal = { ...record, head: { hash, seq }, originals: [original] };
    const cohort = readClosedHistoryCohort(path, save(proposal));
    expect(verifyClosedHistoryCohort(cohort, events, 17)).toEqual(
      new Map([[duplicateId, { legacyHandledDuplicate }]]),
    );
    const forged = {
      ...original,
      legacyHandledDuplicate: { ...legacyHandledDuplicate, recipientReceiptId: WORKER },
    };
    expect(() =>
      verifyClosedHistoryCohort(
        readClosedHistoryCohort(path, save({ ...proposal, originals: [forged] })),
        events,
        17,
      ),
    ).toThrow("closed-history-cohort-entry-mismatch");
    append("review.brief", SENDER, { open: { [duplicateId]: true } });
    expect(() => verifyClosedHistoryCohort(cohort, events, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
  });

  it("binds exact artifact bytes and original receipts across a compacted prefix and later tail", () => {
    const { append, events, path, record, save } = fixture();
    const sha = save();
    const cohort = readClosedHistoryCohort(path, sha);
    expect(cohort).toEqual({ ...record, sha256: sha });
    expect(JSON.stringify(cohort)).not.toContain(BODY);
    append("work.started", OWNER, { id: "wk-0001" });
    expect(verifyClosedHistoryCohort(cohort, events, 18)).toEqual(new Map([[ID, {}]]));
    const original = events[0]!;
    events[0] = {
      ...original,
      payload: { bodySha256: BODY_SHA, id: ID, to: OWNER },
    };
    expect(verifyClosedHistoryCohort(cohort, events, 18)).toEqual(new Map([[ID, {}]]));

    writeFileSync(path, JSON.stringify(record));
    expect(() => readClosedHistoryCohort(path, sha)).toThrow(
      "closed-history-cohort-digest-mismatch",
    );
  });

  it("refuses noncanonical, symlinked and multiply linked artifact paths", () => {
    const { directory, path, save } = fixture();
    const sha = save();
    const alias = join(directory, "alias.json");
    symlinkSync(path, alias);
    expect(() => readClosedHistoryCohort(alias, sha)).toThrow("closed-history-cohort-path-invalid");
    expect(() => readClosedHistoryCohort(`${directory}/./cohort.json`, sha)).toThrow(
      "closed-history-cohort-path-invalid",
    );
    linkSync(path, join(directory, "hardlink.json"));
    expect(() => readClosedHistoryCohort(path, sha)).toThrow("closed-history-cohort-path-invalid");
  });

  it("refuses unrecognized schema, state, window and duplicate or impossible receipts", () => {
    const { path, record, save } = fixture();
    const original = record.originals[0]!;
    for (const data of [
      { ...record, extra: "unexpected" },
      { ...record, schema: 2 },
      { ...record, state: "activation-approved" },
      { ...record, window: 0 },
      { ...record, count: 2 },
      { ...record, count: 2, originals: [original, original] },
      { ...record, originals: [{ ...original, closeSeq: original.originalSeq }] },
      { ...record, originals: [{ ...original, closeSeq: 3 }] },
    ]) {
      expect(() => readClosedHistoryCohort(path, save(data))).toThrow(
        "closed-history-cohort-invalid",
      );
    }
  });

  it("fails closed on a mismatched restored baseline or exact receipt", () => {
    const { append, events, path, record, save } = fixture();
    const cohort = readClosedHistoryCohort(path, save());
    expect(() => verifyClosedHistoryCohort(cohort, events, 16)).toThrow(
      "closed-history-cohort-baseline-mismatch",
    );
    expect(() =>
      verifyClosedHistoryCohort({ ...cohort, head: { hash: GENESIS, seq: 2 } }, events, 17),
    ).toThrow("closed-history-cohort-baseline-mismatch");
    expect(() => verifyClosedHistoryCohort(cohort, [...events].reverse(), 17)).toThrow(
      "closed-history-cohort-baseline-mismatch",
    );
    const original = record.originals[0]!;
    for (const entry of [
      { ...original, owner: SENDER },
      { ...original, disposition: "superseded" },
      { ...original, bodySha256: GENESIS },
    ]) {
      const mismatch = readClosedHistoryCohort(path, save({ ...record, originals: [entry] }));
      expect(() => verifyClosedHistoryCohort(mismatch, events, 17)).toThrow(
        "closed-history-cohort-entry-mismatch",
      );
    }
    append("msg.closed", OWNER, { id: ID, state: "handled" });
    expect(() => verifyClosedHistoryCohort(cohort, events, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
  });

  it("binds a worker-target exception to one exact superseded import with no later close", () => {
    const { append, events, path, record, save } = fixture({});
    const cohort = readClosedHistoryCohort(path, save());
    expect(verifyClosedHistoryCohort(cohort, events, 17)).toEqual(
      new Map([[ID, { legacyWorkerTarget: WORKER }]]),
    );
    const original = record.originals[0]!;
    for (const entry of [
      { ...original, legacyWorkerTarget: "not-a-native-id" },
      { ...original, closeSeq: 2 },
      { ...original, disposition: "handled" },
    ]) {
      expect(() => readClosedHistoryCohort(path, save({ ...record, originals: [entry] }))).toThrow(
        "closed-history-cohort-invalid",
      );
    }
    const mismatch = readClosedHistoryCohort(
      path,
      save({ ...record, originals: [{ ...original, legacyWorkerTarget: ID }] }),
    );
    expect(() => verifyClosedHistoryCohort(mismatch, events, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
    append("msg.closed", OWNER, { id: ID, state: "superseded" });
    expect(() => verifyClosedHistoryCohort(cohort, events, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
  });

  it("refuses a legacy import without the single exact preserved link and disposition", () => {
    const link = { kind: "worker-target", ref: WORKER };
    for (const original of [
      { links: [] },
      { links: [link, { kind: "question", ref: "q-sample" }] },
      { links: [{ ...link, extra: "ignored-by-old-reader" }] },
      { links: [{ kind: "artifact", ref: WORKER }] },
      { state: "handled" },
    ]) {
      const { events, path, save } = fixture(original);
      const cohort = readClosedHistoryCohort(path, save());
      expect(() => verifyClosedHistoryCohort(cohort, events, 17)).toThrow(
        "closed-history-cohort-entry-mismatch",
      );
    }
  });

  it("verifies the exact legacy COMPLETE token and original metadata together with a worker link", () => {
    const body = "The work is cOmPlEtE.";
    const bodySha256 = sha256(body);
    const metadata = { body, bodySha256, legacy: { source: "sample" } };
    const { events, path, record, save } = fixture(metadata);
    const workerEntry = record.originals[0]!;
    const entry = { ...workerEntry, legacyCompleteToken: true };
    const cohort = readClosedHistoryCohort(path, save({ ...record, originals: [entry] }));
    expect(verifyClosedHistoryCohort(cohort, events, 17)).toEqual(
      new Map([[ID, { legacyCompleteToken: true, legacyWorkerTarget: WORKER }]]),
    );
    expect(() =>
      readClosedHistoryCohort(
        path,
        save({
          ...record,
          originals: [{ ...entry, legacyCompleteToken: false }],
        }),
      ),
    ).toThrow("closed-history-cohort-invalid");
    for (const original of [
      { ...metadata, legacy: null },
      { ...metadata, legacy: "sample" },
      {
        ...metadata,
        body: "The work is incomplete.",
        bodySha256: sha256("The work is incomplete."),
      },
    ]) {
      const invalid = fixture(original);
      const denied = readClosedHistoryCohort(
        invalid.path,
        invalid.save({
          ...invalid.record,
          originals: [{ ...invalid.record.originals[0]!, legacyCompleteToken: true }],
        }),
      );
      expect(() => verifyClosedHistoryCohort(denied, invalid.events, 17)).toThrow(
        "closed-history-cohort-entry-mismatch",
      );
    }
  });

  it("binds exact request fields and closes to an intact historical original", () => {
    const request = "historical-intake";
    const { append, events, path, record, save } = fixture({});
    append(
      "request.imported",
      SENDER,
      {
        id: request,
        owner: OWNER,
        question: null,
        source: { reference: `message:${ID}` },
      },
      true,
    );
    append("request.closed", OWNER, { id: request, reason: `Resolved message:${ID}` }, true);
    const closedRequestReferences = [
      { request, seq: 2 },
      { request, seq: 3 },
    ];
    const entry = { ...record.originals[0]!, closedRequestReferences };
    const { hash, seq } = events.at(-1)!;
    const audited = { ...record, head: { hash, seq }, originals: [entry] };
    const cohort = readClosedHistoryCohort(path, save(audited));
    expect(verifyClosedHistoryCohort(cohort, events, 17)).toEqual(
      new Map([[ID, { closedRequestReferences, legacyWorkerTarget: WORKER }]]),
    );

    for (const references of [
      [],
      [{ request, seq: 1 }],
      [{ request, seq: 4 }],
      [
        { request, seq: 2 },
        { request, seq: 2 },
      ],
    ]) {
      expect(() =>
        readClosedHistoryCohort(
          path,
          save({
            ...audited,
            originals: [{ ...entry, closedRequestReferences: references }],
          }),
        ),
      ).toThrow("closed-history-cohort-invalid");
    }
    const wrongRequest = readClosedHistoryCohort(
      path,
      save({
        ...audited,
        originals: [{ ...entry, closedRequestReferences: [{ request: "different", seq: 2 }] }],
      }),
    );
    expect(() => verifyClosedHistoryCohort(wrongRequest, events, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );

    const wrongField = [...events];
    wrongField[2] = { ...wrongField[2]!, payload: { id: request, reason: "Resolved", work: ID } };
    expect(() => verifyClosedHistoryCohort(cohort, wrongField, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
    const wrongOwner = [...events];
    wrongOwner[2] = { ...wrongOwner[2]!, actor: { nativeId: WORKER, role: SENDER } };
    expect(() => verifyClosedHistoryCohort(cohort, wrongOwner, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
    const withoutBody = [...events];
    withoutBody[0] = {
      ...withoutBody[0]!,
      payload: {
        bodySha256: BODY_SHA,
        id: ID,
        links: [{ kind: "worker-target", ref: WORKER }],
        state: "superseded",
        to: OWNER,
      },
    };
    expect(() => verifyClosedHistoryCohort(cohort, withoutBody, 17)).toThrow(
      "closed-history-cohort-entry-mismatch",
    );
  });
});
