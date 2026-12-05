import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { canonicalJson, sha256 } from "../../eventCodec.ts";
import type { Json, StoredEvent } from "../../types.ts";
import { messageReferenceTokens } from "./closedHistoryRequestReferences.ts";

export interface LegacyHandledDuplicate {
  readonly survivorId: string;
  readonly survivorSeq: number;
  readonly recipientReceiptId: string;
}

function references(value: Json, id: string): boolean {
  if (typeof value === "string") {
    for (const token of messageReferenceTokens(value)) {
      if (token === id) {
        return true;
      }
    }
  } else if (value !== null && typeof value === "object") {
    return Object.entries(value).some(
      ([key, child]) => references(key, id) || references(child, id),
    );
  }
  return false;
}

/** Confirm that an exact recipient-attested replacement cannot change legacy delivery dedupe. */
export function verifiedLegacyHandledDuplicate(
  events: readonly StoredEvent[],
  original: StoredEvent,
  approval: LegacyHandledDuplicate,
): boolean {
  const { body, bodySha256, evidence, id, legacy, links, to } = original.payload;
  const survivor = events[approval.survivorSeq - 1];
  const replacement = survivor?.payload;
  const target = Array.isArray(replacement?.links) ? replacement.links[0] : undefined;
  if (
    !isCanonicalUuid(id) ||
    original.kind !== "msg.imported" ||
    original.key !== `msg.imported:${id}` ||
    original.payload.state !== "handled" ||
    original.payload.from !== to ||
    typeof to !== "string" ||
    original.payload.work != null ||
    original.payload.supersededBy != null ||
    original.payload.retention != null ||
    original.payload.unconfirmed !== false ||
    !isRecord(legacy) ||
    legacy.source !== "transport" ||
    legacy.state !== "handled" ||
    !Array.isArray(links) ||
    links.length !== 0 ||
    !Array.isArray(evidence) ||
    evidence.length === 0 ||
    typeof body !== "string" ||
    !/\bcomplete\b/i.test(body) ||
    /[0-9a-f]{40}/.test(body) ||
    sha256(body) !== bodySha256 ||
    survivor?.kind !== "msg.imported" ||
    survivor.key !== `msg.imported:${approval.survivorId}` ||
    survivor.seq !== approval.survivorSeq ||
    survivor.seq >= original.seq ||
    replacement?.id !== approval.survivorId ||
    replacement.state !== "handled" ||
    replacement.from !== to ||
    replacement.to !== to ||
    replacement.body !== body ||
    replacement.bodySha256 !== bodySha256 ||
    replacement.work != null ||
    replacement.supersededBy != null ||
    replacement.retention != null ||
    replacement.intent !== original.payload.intent ||
    replacement.unconfirmed !== original.payload.unconfirmed ||
    !isRecord(replacement.legacy) ||
    replacement.legacy.source !== legacy.source ||
    replacement.legacy.state !== legacy.state ||
    !Array.isArray(replacement.evidence) ||
    canonicalJson(replacement.evidence) !== canonicalJson(evidence) ||
    !Array.isArray(replacement.links) ||
    replacement.links.length !== 1 ||
    !isRecord(target) ||
    Object.keys(target).length !== 2 ||
    target.kind !== "worker-target" ||
    !isCanonicalUuid(target.ref)
  ) {
    return false;
  }
  const receipt = events.find(
    ({ kind, payload }) => kind === "msg.sent" && payload.id === approval.recipientReceiptId,
  );
  const receiptBody = receipt?.payload.body;
  if (
    receipt === undefined ||
    receipt.seq <= original.seq ||
    receipt.actor.role !== to ||
    receipt.actor.worker !== undefined ||
    !isCanonicalUuid(receipt.actor.nativeId) ||
    receipt.key !== `msg.sent:${approval.recipientReceiptId}` ||
    receipt.payload.from !== to ||
    typeof receiptBody !== "string" ||
    sha256(receiptBody) !== receipt.payload.bodySha256 ||
    !references(receiptBody, id) ||
    !references(receiptBody, approval.survivorId) ||
    !Array.isArray(receipt.payload.links) ||
    !receipt.payload.links.some(
      (link) => isRecord(link) && link.kind === "evidence" && typeof link.ref === "string",
    )
  ) {
    return false;
  }
  return !events.some(
    ({ key, kind, payload, seq }) =>
      seq !== original.seq &&
      (references(key, id) ||
        Object.entries(payload).some(
          ([field, value]) =>
            references(field, id) ||
            (!(field === "body" && (kind === "msg.sent" || kind === "msg.imported")) &&
              references(value, id)),
        )),
  );
}
