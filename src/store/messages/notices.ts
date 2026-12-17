// Messages this kit stores on the runner's behalf: runner events, review briefs and
// review health. The sender is `delivery-kit`, the runner's registry role; IDs derive from what
// the message is about, so a repeated call stores nothing new.
import { appReportRoles } from "../../core/configuration/delivery.ts";
import type { GameLayout, Layout } from "../../core/configuration/layout.ts";
import { NAMESPACE_URL, uuid5 } from "../../core/ids.ts";
import { resolveRole } from "../../registry/resolve.ts";
import { readRegistry } from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import { secretShape } from "../secrets.ts";
import { DELIVERY_KIT_ACTOR } from "../sessions/identity.ts";
import type { Actor, MessageLink } from "../types.ts";
import { messageRow, sendMessage } from "./messages.ts";

/** Intermediate CI and deploy events never count as successful outcomes. */
export const INTERMEDIATE_TYPES: ReadonlySet<string> = new Set([
  "ci_pending",
  "ci_running",
  "deploy_pending",
  "deploy_retry",
]);

const ROUTINE_TYPES: ReadonlySet<string> = new Set([
  ...INTERMEDIATE_TYPES,
  "attempt",
  "attempt-captured",
  "attempt_started",
  "ci_success",
  "deploy_disabled",
  "deploy_success",
  "gate_passed",
  "gate_skipped",
  "push",
  "pushed",
  "scheduled-status",
]);

/** Store routine progress and success in the event history and notify faults immediately. */
export function shouldNotifyRunnerEvent(event: {
  readonly type: string;
  readonly status: string | null;
  readonly sha: string | null;
  readonly detail: string | null;
}): boolean {
  const { detail, sha, status, type } = event;
  if (type === "deploy_skipped" && status === "skipped" && sha !== null) {
    const prefix = `Deployment skipped for pushed ${sha}: `;
    const suffix = "; CI pending until verified.";
    return (
      detail !== `${prefix}every changed path is under docs/${suffix}` &&
      detail !== `${prefix}every changed path matches deploy.skipPattern${suffix}`
    );
  }
  return (
    status === "blocked" || status === "failed" || status === "timeout" || !ROUTINE_TYPES.has(type)
  );
}

const CLEAN_LIMIT = 1800;

/** Control characters as spaces, cut to 1800 characters. */
export function clean(value: string): string {
  // eslint-disable-next-line no-control-regex
  return Array.from(value.replace(/[\x00-\x1f\x7f]/g, " "))
    .slice(0, CLEAN_LIMIT)
    .join("");
}

/** A UUID derived from its parts, stable across processes and releases. */
export function derivedId(...parts: readonly (string | number)[]): string {
  return uuid5(NAMESPACE_URL, `coordination-store:${parts.join(":")}`);
}

/** The runner event identity is shared by ingest and archive qualification. */
export function busEventId(game: string, type: string, key: string): string {
  return sha256(`${game}\n${type}\n${key}`);
}

/** The app's events or reports recipient, resolved through the registry when it can. */
export function reportsRecipient(layout: Layout, game: GameLayout): string {
  const role = appReportRoles(game).recipient;
  try {
    return resolveRole(readRegistry(layout), role);
  } catch {
    return role;
  }
}

export interface Notice {
  readonly id: string;
  readonly to: string;
  readonly body: string;
  /** The same body without its free-text detail, stored when the body is secret-shaped. */
  readonly fallback: string;
  readonly links?: readonly MessageLink[];
}

/**
 * Store one notice from a system sender, delivery-kit by default, unless its ID is already
 * stored. Returns true when this call stored it. Runs in the caller's transaction.
 */
export function storeNotice(
  store: Store,
  notice: Notice,
  sender: Actor = DELIVERY_KIT_ACTOR,
): boolean {
  if (messageRow(store, notice.id) !== undefined) {
    return false;
  }
  const body = secretShape(notice.body) === null ? notice.body : notice.fallback;
  return !sendMessage(store, sender, {
    body,
    id: notice.id,
    intent: "queue",
    links: notice.links ?? [],
    to: notice.to,
  }).duplicate;
}
