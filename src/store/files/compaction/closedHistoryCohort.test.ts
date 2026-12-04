import { linkSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { eventHash, sha256 } from "../../eventCodec.ts";
import { GENESIS, type StoredEvent } from "../../types.ts";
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
  function append(kind: string, role: string, payload: StoredEvent["payload"]) {
    const seq = events.length + 1;
    const event = {
      actor: { nativeId: null, role },
      at: AT,
      key: `${kind}:${seq}`,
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
});
