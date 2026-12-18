// Shared store types and errors.
import { ROLE_KEY_PATTERN } from "../core/address.ts";
import type { Actor } from "../registry/schema.ts";
import type { ProjectionIndex } from "./projectionIndex.ts";

export type { Actor } from "../registry/schema.ts";

export const STORE_SCHEMA = 1;
/** A stored role key: `APP` or `APP/ROLE`. */
export const ROLE = ROLE_KEY_PATTERN;
/** The `prev_hash` of the first event. */
export const GENESIS = "0".repeat(64);

export type Json =
  null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };

/** Position and hash of the last event in a verified journal prefix. */
export interface JournalHead {
  readonly seq: number;
  readonly hash: string;
}

export class StoreError extends Error {
  readonly code: string;

  constructor(code: string, detail?: string) {
    super(detail === undefined ? `store: ${code}` : `store: ${code}: ${detail}`);
    this.code = code;
    this.name = "StoreError";
  }
}

/** A refusal that carries a short reason printed after its code. */
export class ReasonedStoreError extends StoreError {
  readonly reason: string;

  constructor(code: string, reason: string) {
    super(code, reason);
    this.reason = reason;
  }
}

/** `text` as a refusal reason: one line of printable ASCII, at most 260 characters. */
export function reasonLine(text: string): string {
  const line = text
    .replace(/\s+/gu, " ")
    .replace(/[^\x20-\x7e]/gu, "?")
    .trim();
  return line.length > 260 ? `${line.slice(0, 257)}...` : line;
}

export function ensure(condition: unknown, code: string): asserts condition {
  if (!condition) {
    throw new StoreError(code);
  }
}

export interface EventInput {
  /** Unique per command; an existing key makes the append a no-op. */
  readonly key: string;
  /** Dotted lower-case kind such as `msg.sent`. */
  readonly kind: string;
  readonly actor: Actor;
  readonly payload: JsonObject;
  /** Defaults to the store clock. */
  readonly at?: string;
}

/**
 * A set of indexes derived from the events and rebuilt by `Store.rebuild`.
 */
export interface Projection {
  readonly tables: readonly string[];
  readonly apply: Readonly<Record<string, (index: ProjectionIndex, event: StoredEvent) => void>>;
}

export interface StoredEvent {
  readonly seq: number;
  readonly key: string;
  readonly kind: string;
  readonly actor: Actor;
  readonly at: string;
  readonly payload: JsonObject;
  readonly prevHash: string;
  readonly hash: string;
}

/** Historical `msg.retained` events and retained imports replay as `delivered`. */
export type MessageState = "sent" | "delivered" | "handled" | "superseded";
export const MESSAGE_STATES: readonly MessageState[] = [
  "sent",
  "delivered",
  "handled",
  "superseded",
];
/** The sender label of historical sends from an unbound caller, which replay as declared. */
export const UNBOUND_MESSAGE_SENDER = "[unbound]";

export interface MessageLink {
  readonly kind: string;
  readonly ref: string;
}

export interface MessageTransfer {
  readonly kind: "work" | "question" | "message";
  readonly ref: string;
  readonly owner: string;
  readonly acceptance: string | null;
}

/** Legacy provenance of an imported message. */
export interface LegacyOrigin {
  readonly state: string;
  readonly payloadHash: string;
  readonly source: string;
}

export interface MessageDecision {
  readonly id: string;
  readonly status: "pending" | "approved" | "declined";
  /** An attestation by the recipient that it displayed the prompt. */
  readonly display: "unknown" | "attested";
  readonly promptRef?: string;
  readonly userReply?: string;
  readonly scope?: string;
}

/** A message as every read prints it. Bodies appear where the read includes them. */
export interface MessageView {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly state: MessageState;
  /** Imported from an uncertain legacy delivery; the recipient alone can say whether it acted. */
  readonly unconfirmed: boolean;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly closedAt: string | null;
  readonly bodySha256: string;
  /**
   * `verified` when the sending session's binding was the sender, or Coordination Kit itself
   * sent it; `declared` when the sender was named with `--from` or recorded without a binding.
   */
  readonly senderVerification: "verified" | "declared";
  /** Recipient decision metadata for an exact original. */
  readonly decision?: MessageDecision;
  readonly links: readonly MessageLink[];
  readonly worker: string | null;
  readonly work: string | null;
  readonly supersededBy: string | null;
  readonly evidence: readonly string[];
  readonly transfer?: MessageTransfer;
  readonly legacy: LegacyOrigin | null;
  readonly body?: string;
  /** A requested body was expired under an independently qualified checkpoint. */
  readonly bodyExpired?: true;
  /** Archive provenance is independent of the historical message disposition. */
  readonly bodyArchived?: "import-only" | "recipient-closed";
}

export type WakeOutcome = "accepted" | "guarded" | "failed" | "ambiguous";

export interface WorkRef {
  readonly repository: string;
  readonly id: string;
}

/** A work item resolved from a command's work reference: its app ID and work ID. */
export interface WorkItem {
  readonly app: string;
  readonly id: string;
}

export interface NativeQuestionIdentity {
  readonly turn: string;
  readonly item: string;
  readonly index: number;
}

/** The Codex thread of a Codex session's question. Its work dependencies are the question's own. */
export interface CodexQuestionInput {
  readonly thread: string;
}

/** Safe links to an exact blocker, or the wake event carrying unresolved evidence. */
export interface WakeBlocker {
  readonly kind: "question" | "hold" | "policy-hold" | "registry" | "wake" | "native-question";
  readonly id: string;
  readonly owner: string | null;
  readonly native?: { readonly turnId: string; readonly itemId: string };
}

export interface WakeGuard {
  readonly status: "clear" | "blocked";
  readonly reason?: string;
  readonly blocker?: WakeBlocker;
}

export interface MessageWakeView {
  readonly outcome: WakeOutcome | "coalesced" | "unknown";
  readonly wake: string | null;
  readonly reason: string | null;
  readonly blocker: WakeBlocker | null;
  readonly nextAction:
    "collect-at-safe-boundary" | "reconcile-without-resending" | "reconcile-original" | "none";
}

export interface UnreadMessage {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly wake: MessageWakeView;
}
