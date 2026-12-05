import { posix } from "node:path";

import { isRecord } from "../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import type { Store } from "../db.ts";
import { REF, sha256 } from "../eventCodec.ts";
import { secretShape } from "../secrets.ts";
import { type Actor, ensure, ROLE } from "../types.ts";
import { workText } from "./work.ts";

const KINDS = ["artifact.tracked", "artifact.closed"] as const;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL = /\p{Cc}/u;

export type ArtifactSubject =
  | { readonly kind: "work"; readonly ref: string }
  | { readonly kind: "task"; readonly ref: string }
  | { readonly kind: "operation"; readonly ref: string };

export interface TrackArtifactInput {
  readonly expires: string;
  readonly path: string;
  readonly purpose: string;
  readonly subject: ArtifactSubject;
}

export interface CloseArtifactInput {
  readonly evidence: string;
  readonly path: string;
  readonly trackedSeq: number;
}

export interface ArtifactRecord extends TrackArtifactInput {
  readonly closed: {
    readonly at: string;
    readonly evidence: string;
    readonly seq: number;
  } | null;
  readonly owner: string;
  readonly trackedAt: string;
  readonly trackedSeq: number;
}

interface ArtifactResult {
  readonly artifact: ArtifactRecord;
  readonly duplicate: boolean;
}

type Reader = Pick<Store, "events">;

function artifactPath(value: unknown): string {
  ensure(
    typeof value === "string" &&
      posix.isAbsolute(value) &&
      value !== "/" &&
      posix.resolve(value) === value &&
      Buffer.byteLength(value) <= 4095 &&
      !CONTROL.test(value),
    "invalid-artifact-path",
  );
  ensure(secretShape(value) === null, "secret-shaped-text");
  return value;
}

function artifactText(value: unknown, code: string): string {
  ensure(typeof value === "string" && !CONTROL.test(value), code);
  return workText(value, code);
}

function artifactSubject(value: unknown): ArtifactSubject {
  ensure(isRecord(value) && typeof value.ref === "string", "invalid-artifact-subject");
  const { kind, ref } = value;
  if (kind === "work") {
    const parts = ref.split(":");
    ensure(parts.length === 2 && parts.every((part) => ID.test(part)), "invalid-artifact-subject");
  } else if (kind === "operation") {
    ensure(REF.test(ref) && secretShape(ref) === null, "invalid-artifact-subject");
  } else {
    ensure(kind === "task" && ID.test(ref), "invalid-artifact-subject");
  }
  return { kind, ref };
}

function actorOwner(actor: Actor): string {
  ensure(
    actor.role !== null &&
      ROLE.test(actor.role) &&
      isCanonicalUuid(actor.nativeId) &&
      actor.worker === undefined,
    "artifact-owner-unbound",
  );
  return actor.role;
}

function trackKey(path: string, previousTrack: number): string {
  return `artifact.tracked:${sha256(path)}:${previousTrack}`;
}

function closeKey(path: string, trackedSeq: number): string {
  return `artifact.closed:${sha256(path)}:${trackedSeq}`;
}

function artifactRecords(store: Reader, path?: string, throughTrack?: number) {
  const records = new Map<string, ArtifactRecord>();
  for (const event of store.events({ kinds: KINDS })) {
    if (path !== undefined && event.payload.path !== path) {
      continue;
    }
    const recordedPath = artifactPath(event.payload.path);
    const owner = actorOwner(event.actor);
    const previous = records.get(recordedPath);
    ensure(owner === event.payload.owner, "artifact-history-invalid");

    if (event.kind === "artifact.tracked") {
      ensure(
        (previous === undefined || previous.closed !== null) &&
          event.key === trackKey(recordedPath, previous?.trackedSeq ?? 0),
        "artifact-history-invalid",
      );
      if (throughTrack !== undefined && event.seq > throughTrack) {
        break;
      }
      records.set(recordedPath, {
        closed: null,
        expires: artifactText(event.payload.expires, "invalid-artifact-expiry"),
        owner,
        path: recordedPath,
        purpose: artifactText(event.payload.purpose, "invalid-artifact-purpose"),
        subject: artifactSubject(event.payload.subject),
        trackedAt: event.at,
        trackedSeq: event.seq,
      });
    } else {
      ensure(
        previous !== undefined &&
          previous.closed === null &&
          previous.owner === owner &&
          previous.trackedSeq === event.payload.trackedSeq &&
          event.key === closeKey(recordedPath, previous.trackedSeq),
        "artifact-history-invalid",
      );
      records.set(recordedPath, {
        ...previous,
        closed: {
          at: event.at,
          evidence: artifactText(event.payload.evidence, "invalid-artifact-evidence"),
          seq: event.seq,
        },
      });
    }
  }
  return records;
}

/** The latest tracking receipt for this path, whether open or closed. */
export function artifactAt(store: Reader, path: string): ArtifactRecord | undefined {
  return artifactRecords(store, artifactPath(path)).get(path);
}

/** Latest tracking receipts, in tracking order, optionally narrowed to an owner. */
export function listArtifacts(store: Reader, owner?: string): ArtifactRecord[] {
  return [...artifactRecords(store).values()]
    .filter((record) => owner === undefined || record.owner === owner)
    .sort((a, b) => a.trackedSeq - b.trackedSeq);
}

/** Track one normalized path for the bound role. Expiry describes a review boundary. */
export function trackArtifact(
  store: Store,
  actor: Actor,
  input: TrackArtifactInput,
): ArtifactResult {
  const owner = actorOwner(actor);
  const path = artifactPath(input.path);
  const purpose = artifactText(input.purpose, "invalid-artifact-purpose");
  const expires = artifactText(input.expires, "invalid-artifact-expiry");
  const subject = artifactSubject(input.subject);
  return store.transaction(() => {
    const previous = artifactAt(store, path);
    if (previous?.closed === null) {
      ensure(previous.owner === owner, "artifact-owner-mismatch");
      ensure(
        previous.expires === expires &&
          previous.purpose === purpose &&
          previous.subject.kind === subject.kind &&
          previous.subject.ref === subject.ref,
        "artifact-track-conflict",
      );
      return { artifact: previous, duplicate: true };
    }
    const { event } = store.append({
      actor,
      key: trackKey(path, previous?.trackedSeq ?? 0),
      kind: "artifact.tracked",
      payload: { expires, owner, path, purpose, subject },
    });
    return {
      artifact: {
        closed: null,
        expires,
        owner,
        path,
        purpose,
        subject,
        trackedAt: event.at,
        trackedSeq: event.seq,
      },
      duplicate: false,
    };
  });
}

/** Close the exact tracking receipt. A retry cannot affect a replacement at the same path. */
export function closeArtifact(
  store: Store,
  actor: Actor,
  input: CloseArtifactInput,
): ArtifactResult {
  const owner = actorOwner(actor);
  const path = artifactPath(input.path);
  const evidence = artifactText(input.evidence, "invalid-artifact-evidence");
  const { trackedSeq } = input;
  ensure(Number.isSafeInteger(trackedSeq) && trackedSeq > 0, "invalid-artifact-track-sequence");
  return store.transaction(() => {
    const artifact = artifactRecords(store, path, trackedSeq).get(path);
    ensure(artifact?.trackedSeq === trackedSeq, "artifact-track-unavailable");
    ensure(artifact.owner === owner, "artifact-owner-mismatch");
    if (artifact.closed !== null) {
      ensure(artifact.closed.evidence === evidence, "artifact-close-conflict");
      return { artifact, duplicate: true };
    }
    const { event } = store.append({
      actor,
      key: closeKey(path, trackedSeq),
      kind: "artifact.closed",
      payload: { evidence, owner, path, trackedSeq },
    });
    return {
      artifact: { ...artifact, closed: { at: event.at, evidence, seq: event.seq } },
      duplicate: false,
    };
  });
}
