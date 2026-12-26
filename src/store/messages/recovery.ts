// Event-driven wake recovery: a report to the workspace coordinator, the default role of the
// project at `.`, when a role's wakes keep failing. The report ID derives from the role and pull
// epoch, so a repeat stores nothing new. The sender is the reserved `coordination-kit/watchdog`.
import { type Layout, rootProject } from "../../core/configuration/layout.ts";
import { leadAt } from "../../registry/sessions.ts";
import { readRegistry } from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { WATCHDOG_ACTOR } from "../sessions/identity.ts";
import { messageRow, sendMessage, waitingRows } from "./messages.ts";
import { derivedId } from "./notices.ts";

/** Counted failed or refused wakes since the role last read its messages that trigger one report. */
const WAKE_FAILURE_THRESHOLD = 3;
const WAKE_FAILURE_REPORT = "wake-failure-report";
const LISTED = 20;

/**
 * The role that receives wake failure reports: the default role of the project at `.` (its only
 * role, or its `defaultRole`). Null when no single project is at `.` or that role has no session; a
 * registry that cannot be read propagates.
 */
export function workspaceCoordinator(layout: Layout): string | null {
  const project = rootProject(layout);
  if (project === null) {
    return null;
  }
  const address = layout.config.projects[project]!.defaultRole;
  return leadAt(readRegistry(layout), address) === undefined ? null : address;
}

function listed(ids: readonly string[]): string {
  const shown = ids.slice(0, LISTED).join(", ");
  return ids.length > LISTED ? `${shown} and ${ids.length - LISTED} more` : shown;
}

/**
 * The report ID for one role and pull epoch: the event key of its last read, null before the
 * first. A key, unlike a sequence number, is the same after `store prune`.
 */
export function wakeFailureReportId(address: string, readKey: string | null): string {
  return derivedId(WAKE_FAILURE_REPORT, address, readKey ?? "unread");
}

/**
 * Store one report to the coordinator once `address` reaches the failure threshold in its current
 * pull epoch. Returns the coordinator when this call stored the report. Runs in the caller's
 * transaction.
 */
export function reportWakeFailures(store: Store, layout: Layout, address: string): string | null {
  const row = store.index.get("wake_failures", [address]);
  if (row === undefined || Number(row.count) < WAKE_FAILURE_THRESHOLD) {
    return null;
  }
  const id = wakeFailureReportId(address, (row.read_key as string | null | undefined) ?? null);
  if (messageRow(store, id) !== undefined) {
    return null;
  }
  const coordinator = workspaceCoordinator(layout);
  if (coordinator === null || coordinator === address) {
    return null;
  }
  const wakes = JSON.parse(row.wakes as string) as string[];
  const unread = waitingRows(store, address, ["sent"]).map((message) => message.id as string);
  const body = [
    `Wakes for ${address} keep failing: ${Number(row.count)} refused or failed wakes since it ` +
      "last read its messages.",
    `Wakes: ${listed(wakes)}.`,
    `Unread messages: ${unread.length === 0 ? "none" : listed(unread)}.`,
    "Check the role's sessions, then have it read its messages.",
  ].join("\n");
  sendMessage(store, WATCHDOG_ACTOR, {
    body,
    id,
    links: [
      { kind: "event-kind", ref: WAKE_FAILURE_REPORT },
      { kind: "address", ref: address },
      ...wakes.map((ref) => ({ kind: "wake", ref })),
      ...unread.slice(0, LISTED).map((ref) => ({ kind: "message", ref })),
    ],
    to: coordinator,
  });
  return coordinator;
}
