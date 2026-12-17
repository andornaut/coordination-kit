// Event-driven wake recovery: a report to the workspace coordinator, the default role of the app at
// `.`, when a role's wakes keep failing. The report ID derives from the role and pull epoch, so a
// repeat stores nothing new. The sender is the reserved `coordination-kit/watchdog`.
import { type Layout, rootApp } from "../../core/configuration/layout.ts";
import { resolveRole, UnknownRole } from "../../registry/resolve.ts";
import { readRegistry } from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { WATCHDOG_ACTOR } from "../sessions/identity.ts";
import { messageRow, messageRows } from "./messages.ts";
import { derivedId, storeNotice } from "./notices.ts";

/** Counted failed or guarded wakes since the role's last inbox read that trigger one report. */
export const WAKE_FAILURE_THRESHOLD = 3;
export const WAKE_FAILURE_REPORT = "wake-failure-report";
const LISTED = 20;

/**
 * The role that receives wake failure reports: the default role of the app at `.` (its only role,
 * or its `defaultRole`), resolved through the registry. Null when no single app is at `.` or the
 * registry has no such role; a registry that cannot be read propagates.
 */
export function workspaceCoordinator(layout: Layout): string | null {
  const app = rootApp(layout);
  if (app === null) {
    return null;
  }
  try {
    return resolveRole(readRegistry(layout), layout.config.apps[app]!.defaultRole);
  } catch (error) {
    if (error instanceof UnknownRole) {
      return null;
    }
    throw error;
  }
}

function listed(ids: readonly string[]): string {
  const shown = ids.slice(0, LISTED).join(", ");
  return ids.length > LISTED ? `${shown} and ${ids.length - LISTED} more` : shown;
}

/** The report ID for one role and pull epoch, the sequence of its last inbox read. */
export function wakeFailureReportId(role: string, readSeq: number): string {
  return derivedId(WAKE_FAILURE_REPORT, role, readSeq);
}

/**
 * Store one report to the coordinator once `role` reaches the failure threshold in its current
 * pull epoch. Returns the coordinator when this call stored the report. Runs in the caller's
 * transaction.
 */
export function reportWakeFailures(store: Store, layout: Layout, role: string): string | null {
  const row = store.index.get("wake_failures", [role]);
  if (row === undefined || Number(row.count) < WAKE_FAILURE_THRESHOLD) {
    return null;
  }
  const id = wakeFailureReportId(role, Number(row.read_seq));
  if (messageRow(store, id) !== undefined) {
    return null;
  }
  const coordinator = workspaceCoordinator(layout);
  if (coordinator === null || coordinator === role) {
    return null;
  }
  const wakes = JSON.parse(row.wakes as string) as string[];
  const unread = messageRows(store, role, ["sent"]).map((message) => message.id as string);
  const header =
    `Wakes for ${role} keep failing: ${Number(row.count)} guarded or failed wakes since its ` +
    "last inbox read.";
  const body = [
    header,
    `Wakes: ${listed(wakes)}.`,
    `Unread messages: ${unread.length === 0 ? "none" : listed(unread)}.`,
    "Check the role's binding, holds and session, then have it collect its inbox.",
  ].join("\n");
  const notice = {
    body,
    fallback: header,
    id,
    links: [
      { kind: "event-kind", ref: WAKE_FAILURE_REPORT },
      { kind: "role", ref: role },
      ...wakes.map((ref) => ({ kind: "wake", ref })),
      ...unread.slice(0, LISTED).map((ref) => ({ kind: "message", ref })),
    ],
    to: coordinator,
  };
  const stored = storeNotice(store, WATCHDOG_ACTOR, notice);
  return stored ? coordinator : null;
}
