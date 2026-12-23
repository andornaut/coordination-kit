// Shared store types and errors.
import { CREW_KEY_PATTERN } from "../core/address.ts";
import type { Actor } from "../registry/schema.ts";
import type { ProjectionIndex } from "./projectionIndex.ts";

export type { Actor } from "../registry/schema.ts";

export const STORE_SCHEMA = 1;
/** A stored crew key: `APP` or `APP/CREW`. */
export const CREW = CREW_KEY_PATTERN;
/** The `prev_hash` of the first event. */
export const GENESIS = "0".repeat(64);
/** A dotted lower-case event kind such as `msg.sent`. */
export const EVENT_KIND = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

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

/** A refusal whose line adds fields after its reason, such as the blockers it names. */
export class DetailedStoreError extends ReasonedStoreError {
  readonly details: JsonObject;

  constructor(code: string, reason: string, details: JsonObject) {
    super(code, reason);
    this.details = details;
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

/** A set of indexes derived from the events. */
export interface Projection {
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

export type MessageState = "sent" | "taken" | "closed";

export interface MessageLink {
  readonly kind: string;
  readonly ref: string;
}

/** A message as every read prints it. Bodies appear where the read includes them. */
export interface MessageView {
  readonly id: string;
  readonly from: string;
  /**
   * The root of the other workspace whose crew `from` is; else null. `from` is
   * `coordination-kit/workspace` for a session elsewhere whose crew is unknown.
   */
  readonly fromRoot: string | null;
  /** The session that sent it, of the root it was sent from; null when none is known. */
  readonly fromSession: string | null;
  /**
   * The conversation that sent a `verified` message: the sender's bound session. Null for a
   * `declared` sender and for Coordination Kit itself.
   */
  readonly fromConversation: string | null;
  /** The crew's address. */
  readonly to: string;
  /** The one session it was sent to, else null. */
  readonly session: string | null;
  /** The `APP:WORK_ID` item it was sent to, else null. */
  readonly item: string | null;
  /** For information only: it never waits, and the session that reads it closes it. */
  readonly fyi: boolean;
  readonly state: MessageState;
  readonly createdAt: string;
  /** The session that has the message, while it is taken. */
  readonly takenBy: string | null;
  readonly takenAt: string | null;
  readonly closedAt: string | null;
  readonly bodySha256: string;
  /**
   * `verified` when the sending session was the sender, or Coordination Kit itself sent
   * it; `declared` when the sender was named with `--from` or recorded without a session.
   */
  readonly senderVerification: "verified" | "declared";
  readonly links: readonly MessageLink[];
  readonly work: string | null;
  readonly supersededBy: string | null;
  readonly evidence: readonly string[];
  readonly body?: string;
}

export type WakeOutcome = "accepted" | "refused" | "failed" | "ambiguous";

export interface WorkRef {
  readonly repository: string;
  readonly id: string;
}

/** A work item resolved from a command's work reference: its app ID and work ID. */
export interface WorkItem {
  readonly app: string;
  readonly id: string;
}

/** The Codex thread of a Codex session's question. Its work dependencies are the question's own. */
export interface CodexQuestionInput {
  readonly thread: string;
}

/** Safe links to an exact blocker, or the wake event carrying unresolved evidence. */
export interface WakeBlocker {
  readonly kind: "question" | "registry" | "wake";
  readonly id: string;
  readonly owner: string | null;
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
    "take-at-safe-boundary" | "reconcile-without-resending" | "reconcile-message" | "none";
}

export interface UnreadMessage {
  readonly id: string;
  readonly from: string;
  readonly fromRoot: string | null;
  readonly to: string;
  readonly session: string | null;
  readonly wake: MessageWakeView;
}
