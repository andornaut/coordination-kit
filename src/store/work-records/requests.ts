// Requests imported from the retired request ledger. Nothing imports or closes them any more; replay
// projects each historical `request.imported` and `request.closed` event and `status` lists the open
// ones as `requested`.
import { isRecord } from "../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { sha256 } from "../eventCodec.ts";
import { MESSAGE_ID } from "../messages/messages.ts";
import type { ProjectionIndex, ProjectionRow } from "../projectionIndex.ts";
import type { StoredEvent } from "../types.ts";

export interface RequestRecord {
  readonly id: string;
  readonly owner: string;
  readonly kind: string;
  readonly summary: string;
  /** The ledger state at import: open, started, blocked, waiting, ready, checked, ... */
  readonly state: string;
  /** The ledger question status (`pending`, `answered`, ...), or null without a question. */
  readonly question: string | null;
  readonly source: { readonly origin: string | null; readonly reference: string | null };
  /** Work IDs the request names. */
  readonly work: readonly string[];
  readonly reason: string | null;
  readonly requiredOwner: string | null;
  /** The ledger's last update before import. */
  readonly updatedAt: string;
  readonly importedAt: string;
  readonly closed: {
    readonly at: string;
    readonly reason: string;
    readonly work: string | null;
  } | null;
}

/** Only an exact message reference identifies a source original. */
export function requestSourceMessageId(reference: unknown): string | null {
  if (typeof reference !== "string" || reference.trim() !== reference) {
    return null;
  }
  if (isCanonicalUuid(reference)) {
    return reference;
  }
  const id = /^(?:message|msg):(.+)$/.exec(reference)?.[1];
  return id !== undefined && MESSAGE_ID.test(id) ? id : null;
}

/** Check the identity against an intact original, including the actual body digest. */
export function verifiedRequestSourceMessage(
  original: StoredEvent | undefined,
  proof: unknown,
): boolean {
  if (
    !isRecord(proof) ||
    Object.keys(proof).length !== 3 ||
    (original?.kind !== "msg.sent" && original?.kind !== "msg.imported")
  ) {
    return false;
  }
  const { body, bodySha256, id } = original.payload;
  return (
    typeof id === "string" &&
    MESSAGE_ID.test(id) &&
    id === proof.id &&
    original.seq === proof.originalSeq &&
    typeof body === "string" &&
    typeof bodySha256 === "string" &&
    bodySha256 === proof.bodySha256 &&
    sha256(body) === bodySha256
  );
}

type Row = ProjectionRow;

function view(row: Row): RequestRecord {
  const string = (key: string): string | null => (row[key] as string | null) ?? null;
  return {
    closed:
      row.closed_at === null
        ? null
        : {
            at: row.closed_at as string,
            reason: row.close_reason as string,
            work: string("close_work"),
          },
    id: row.id as string,
    importedAt: row.imported_at as string,
    kind: row.kind as string,
    owner: row.owner as string,
    question: string("question"),
    reason: string("reason"),
    requiredOwner: string("required_owner"),
    source: { origin: string("source_origin"), reference: string("source_reference") },
    state: row.state as string,
    summary: row.summary as string,
    updatedAt: row.updated_at as string,
    work: JSON.parse(row.work as string) as string[],
  };
}

/** Every imported request in import order. */
export function readRequests(index: ProjectionIndex): RequestRecord[] {
  return [...index.rows("requests")]
    .sort((a, b) => Number(a.imported_seq) - Number(b.imported_seq))
    .map(view);
}
