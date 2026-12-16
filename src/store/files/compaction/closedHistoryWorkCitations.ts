import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { REF, sha256 } from "../../eventCodec.ts";
import { ensure, ROLE, type StoredEvent } from "../../types.ts";
import { evidenceKey, WORK_ID } from "../../work-records/work.ts";
import { messageReferenceTokens } from "./closedHistoryRequestReferences.ts";

const HEX = /^[0-9a-f]{64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const WORK_TRANSITIONS = new Set([
  "work.started",
  "work.blocked",
  "work.unblocked",
  "work.finished",
  "work.retained",
]);
const PROOF_KEYS = [
  "deploySeq",
  "deployedSeq",
  "deploymentSha256",
  "field",
  "finishSeq",
  "replacementRef",
  "replacementSha256",
  "resolutionSeq",
  "seq",
];

export interface WorkCitationProof {
  readonly field: "work.blocked.reason" | "work.evidence.ref";
  readonly seq: number;
  readonly resolutionSeq: number;
  readonly finishSeq: number;
  readonly deployedSeq: number;
  readonly deploySeq: number;
  readonly replacementRef: string;
  readonly replacementSha256: string;
  readonly deploymentSha256: string;
  readonly ackCloseSeq?: number;
}

export function readWorkCitation(value: unknown, head: number): WorkCitationProof | undefined {
  if (value === undefined) {
    return undefined;
  }
  const seq = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= head;
  ensure(
    isRecord(value) &&
      Object.keys(value).sort().join(",") ===
        [...PROOF_KEYS, ...(value.ackCloseSeq === undefined ? [] : ["ackCloseSeq"])]
          .sort()
          .join(",") &&
      (value.field === "work.blocked.reason" || value.field === "work.evidence.ref") &&
      seq(value.seq) &&
      seq(value.resolutionSeq) &&
      seq(value.finishSeq) &&
      seq(value.deployedSeq) &&
      seq(value.deploySeq) &&
      value.seq < value.resolutionSeq &&
      value.resolutionSeq < value.deploySeq &&
      value.deploySeq < value.deployedSeq &&
      value.deployedSeq < value.finishSeq &&
      (value.ackCloseSeq === undefined ||
        (value.field === "work.evidence.ref" &&
          seq(value.ackCloseSeq) &&
          value.resolutionSeq < value.ackCloseSeq &&
          value.ackCloseSeq < value.deploySeq)) &&
      typeof value.replacementRef === "string" &&
      REF.test(value.replacementRef) &&
      typeof value.replacementSha256 === "string" &&
      HEX.test(value.replacementSha256) &&
      typeof value.deploymentSha256 === "string" &&
      HEX.test(value.deploymentSha256),
    "closed-history-cohort-invalid",
  );
  return value as unknown as WorkCitationProof;
}

function bound(event: StoredEvent | undefined, role: unknown): event is StoredEvent {
  return (
    event !== undefined &&
    typeof role === "string" &&
    ROLE.test(role) &&
    event.actor.role === role &&
    isCanonicalUuid(event.actor.nativeId) &&
    event.actor.worker === undefined
  );
}

export function handledNativeOriginal(
  original: StoredEvent,
  close: StoredEvent | undefined,
): close is StoredEvent {
  const { from, id, to, worker } = original.payload;
  return (
    original.kind === "msg.sent" &&
    original.key === `msg.sent:${String(id)}` &&
    bound(original, from) &&
    worker == null &&
    bound(close, to) &&
    original.seq < close.seq &&
    close.kind === "msg.closed" &&
    close.key === `msg.closed:${String(id)}` &&
    close.payload.id === id &&
    close.payload.state === "handled" &&
    close.payload.supersededBy == null
  );
}

function cites(event: StoredEvent, ref: string): boolean {
  return Array.isArray(event.payload.evidence) && event.payload.evidence.includes(ref);
}

function sameWork(event: StoredEvent, repository: string, id: string): boolean {
  return event.payload.repository === repository && event.payload.id === id;
}

function stage(
  event: StoredEvent | undefined,
  owner: string,
  repository: string,
  id: string,
  name: "implemented" | "merged" | "verified" | "deployed",
): event is StoredEvent {
  if (!bound(event, owner) || event.kind !== "work.evidence" || !sameWork(event, repository, id)) {
    return false;
  }
  const { ref, sha, stage } = event.payload;
  return (
    stage === name &&
    typeof sha === "string" &&
    COMMIT.test(sha) &&
    typeof ref === "string" &&
    REF.test(ref) &&
    event.key === evidenceKey({ evidenceRef: ref, ref: { id, repository }, sha, stage: name })
  );
}

function link(event: StoredEvent, kind: string, ref: unknown): boolean {
  return (
    Array.isArray(event.payload.links) &&
    event.payload.links.some((item) => isRecord(item) && item.kind === kind && item.ref === ref)
  );
}

/** The cohort digest binds the audited artifact bytes. This check binds them to the journal. */
export function verifiedWorkCitation(
  events: readonly StoredEvent[],
  original: StoredEvent,
  close: StoredEvent,
  proof: WorkCitationProof,
): boolean {
  const { id: message } = original.payload;
  const citation = events[proof.seq - 1];
  const finish = events[proof.finishSeq - 1];
  const resolution = events[proof.resolutionSeq - 1];
  const deployed = events[proof.deployedSeq - 1];
  const deploy = events[proof.deploySeq - 1];
  const { id, owner, repository } = finish?.payload ?? {};
  if (
    !isCanonicalUuid(message) ||
    typeof repository !== "string" ||
    !ROLE.test(repository) ||
    typeof id !== "string" ||
    !WORK_ID.test(id) ||
    typeof owner !== "string" ||
    !bound(finish, owner) ||
    finish.kind !== "work.finished" ||
    finish.key !== `work.finished:${repository}:${id}` ||
    (finish.payload.status !== undefined && finish.payload.status !== "done") ||
    finish.payload.successors !== undefined ||
    !bound(citation, owner) ||
    !sameWork(citation, repository, id) ||
    citation.seq <= original.seq ||
    !stage(deployed, owner, repository, id, "deployed") ||
    deploy?.kind !== "bus.event" ||
    deploy.actor.role !== "delivery-kit" ||
    deploy.actor.nativeId !== null ||
    deploy.actor.worker !== undefined ||
    deploy.key !== `bus.event:${String(deploy.payload.id)}` ||
    deploy.payload.appId !== repository ||
    deploy.payload.sha !== deployed.payload.sha ||
    deploy.payload.type !== "deploy_success" ||
    deploy.payload.kind !== "deploy" ||
    deploy.payload.status !== "ok" ||
    events
      .slice(citation.seq)
      .some(
        (event) =>
          sameWork(event, repository, id) &&
          (WORK_TRANSITIONS.has(event.kind) ||
            (event.kind === "work.ready" && event.seq > finish.seq)) &&
          event.seq !== finish.seq &&
          (proof.field !== "work.blocked.reason" || event.seq !== proof.resolutionSeq),
      )
  ) {
    return false;
  }
  if (proof.field === "work.blocked.reason") {
    const reason = citation.payload.reason;
    return (
      citation.kind === "work.blocked" &&
      citation.key.startsWith(`work.blocked:${repository}:${id}:`) &&
      typeof reason === "string" &&
      [...messageReferenceTokens(reason)].includes(message) &&
      close.actor.role === owner &&
      close.payload.work === id &&
      close.seq < citation.seq &&
      cites(close, proof.replacementRef) &&
      bound(resolution, owner) &&
      resolution.kind === "work.unblocked" &&
      sameWork(resolution, repository, id) &&
      resolution.key === `work.unblocked:${repository}:${id}:${citation.seq}`
    );
  }
  if (citation.payload.ref !== `message:${message}`) {
    return false;
  }
  if (proof.ackCloseSeq === undefined) {
    return (
      stage(citation, owner, repository, id, "implemented") &&
      stage(resolution, owner, repository, id, "verified") &&
      resolution.payload.sha === citation.payload.sha &&
      resolution.payload.ref === proof.replacementRef &&
      close.payload.work === id &&
      original.actor.role === owner
    );
  }
  const ack = events[proof.ackCloseSeq - 1];
  return (
    stage(citation, owner, repository, id, "merged") &&
    resolution !== undefined &&
    handledNativeOriginal(resolution, ack) &&
    typeof resolution.payload.body === "string" &&
    sha256(resolution.payload.body) === resolution.payload.bodySha256 &&
    resolution.payload.from === owner &&
    resolution.payload.to === original.payload.from &&
    close.actor.role === owner &&
    resolution.seq < close.seq &&
    typeof resolution.payload.id === "string" &&
    cites(close, `message:${resolution.payload.id}`) &&
    link(resolution, "message", message) &&
    link(resolution, "commit", citation.payload.sha) &&
    link(resolution, "work", `${repository}:${id}`) &&
    ack.payload.work === id &&
    proof.replacementRef === `message:${resolution.payload.id}` &&
    resolution.payload.bodySha256 === proof.replacementSha256
  );
}
