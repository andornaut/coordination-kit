import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { MEMORY, Store } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import { artifactAt, closeArtifact, listArtifacts, trackArtifact } from "./artifacts.ts";

const OWNER = { nativeId: "00000000-0000-4000-8000-000000000101", role: "sample-kit" };
const NEXT_OWNER = { nativeId: "00000000-0000-4000-8000-000000000102", role: "next-owner" };
const TRACK = {
  expires: "After exact CI and reviewer release",
  path: "/tmp/sample-artifact/check",
  purpose: "Retain exact review output",
  subject: { kind: "work", ref: "sample-kit:sk-0001" },
} as const;

describe("artifact lifecycle", () => {
  it("retries exact receipts without changing a replacement at the same path", () => {
    const journal = join(mkdtempSync(join(tmpdir(), "store-artifacts-")), "coordination");
    const store = Store.open(TEST_CLOCK, journal);
    const other = Store.open(TEST_CLOCK, journal);
    const hash = sha256(TRACK.path);
    const first = trackArtifact(store, OWNER, TRACK);
    expect(first).toMatchObject({
      artifact: { closed: null, owner: OWNER.role },
      duplicate: false,
    });
    expect(trackArtifact(other, OWNER, TRACK)).toEqual({ ...first, duplicate: true });
    expect(() => trackArtifact(other, NEXT_OWNER, TRACK)).toThrow("artifact-owner-mismatch");
    expect(() => trackArtifact(other, OWNER, { ...TRACK, purpose: "different" })).toThrow(
      "artifact-track-conflict",
    );
    const close = {
      evidence: "The reviewer released the exact check",
      path: TRACK.path,
      trackedSeq: first.artifact.trackedSeq,
    };
    expect(() => closeArtifact(other, NEXT_OWNER, close)).toThrow("artifact-owner-mismatch");
    const closed = closeArtifact(store, OWNER, close);
    const replacement = trackArtifact(other, NEXT_OWNER, {
      ...TRACK,
      subject: { kind: "operation", ref: "message:00000000-0000-4000-8000-000000000101" },
    });
    expect(replacement.artifact.trackedSeq).toBeGreaterThan(first.artifact.trackedSeq);
    expect(closeArtifact(store, OWNER, close)).toEqual({ ...closed, duplicate: true });
    expect(() => closeArtifact(store, OWNER, { ...close, evidence: "new evidence" })).toThrow(
      "artifact-close-conflict",
    );
    expect(() =>
      closeArtifact(store, OWNER, { ...close, trackedSeq: replacement.artifact.trackedSeq }),
    ).toThrow("artifact-owner-mismatch");
    expect(store.events().map(({ key }) => key)).toEqual([
      `artifact.tracked:${hash}:0`,
      `artifact.closed:${hash}:${first.artifact.trackedSeq}`,
      `artifact.tracked:${hash}:${first.artifact.trackedSeq}`,
    ]);
    store.close();
    other.close();

    const reopened = Store.open(TEST_CLOCK, journal);
    try {
      expect(artifactAt(reopened, TRACK.path)).toEqual(replacement.artifact);
      expect(closeArtifact(reopened, OWNER, close)).toEqual({ ...closed, duplicate: true });
      expect(listArtifacts(reopened, OWNER.role)).toEqual([]);
      expect(listArtifacts(reopened, NEXT_OWNER.role)).toEqual([replacement.artifact]);
      expect(reopened.verify().events).toBe(3);
    } finally {
      reopened.close();
    }
  });

  it("lists the latest current and closed receipts and treats expiry as guidance", () => {
    const store = Store.open(TEST_CLOCK, MEMORY);
    try {
      const tracked = trackArtifact(store, OWNER, {
        ...TRACK,
        expires: "2025-01-01T00:00:00Z",
        subject: { kind: "task", ref: "issue-123" },
      }).artifact;
      expect(artifactAt(store, TRACK.path)).toEqual(tracked);
      const open = trackArtifact(store, OWNER, { ...TRACK, path: "/tmp/sample-artifact/next" });
      const closed = closeArtifact(store, OWNER, {
        evidence: "Replaced by an accepted artifact",
        path: TRACK.path,
        trackedSeq: tracked.trackedSeq,
      });
      expect(listArtifacts(store)).toEqual([closed.artifact, open.artifact]);
      expect(listArtifacts(store, NEXT_OWNER.role)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("refuses invalid paths, metadata, ownership and tracking receipts without appending", () => {
    const store = Store.open(TEST_CLOCK, MEMORY);
    try {
      for (const path of [
        "/",
        "relative",
        "/tmp/../sample",
        "/tmp//sample",
        "/tmp/sample/",
        "/tmp/sample\nnext",
      ]) {
        expect(() => trackArtifact(store, OWNER, { ...TRACK, path })).toThrow(
          "invalid-artifact-path",
        );
      }
      expect(() =>
        trackArtifact(store, OWNER, { ...TRACK, subject: { kind: "work", ref: "sk-0001" } }),
      ).toThrow("invalid-artifact-subject");
      expect(() => trackArtifact(store, OWNER, { ...TRACK, expires: "" })).toThrow(
        "invalid-artifact-expiry",
      );
      expect(() =>
        trackArtifact(store, OWNER, { ...TRACK, purpose: "-----BEGIN PRIVATE KEY-----" }),
      ).toThrow("secret-shaped-text");
      expect(() => trackArtifact(store, { ...OWNER, nativeId: null }, TRACK)).toThrow(
        "artifact-owner-unbound",
      );
      expect(() => trackArtifact(store, { ...OWNER, worker: "unverified" }, TRACK)).toThrow(
        "artifact-owner-unbound",
      );
      expect(() =>
        closeArtifact(store, OWNER, { evidence: "Reviewed", path: TRACK.path, trackedSeq: 1 }),
      ).toThrow("artifact-track-unavailable");
      expect(store.events()).toEqual([]);
    } finally {
      store.close();
    }
  });
});
