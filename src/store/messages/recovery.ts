// Event-driven wake recovery: a report to the workspace coordinator, the default crew of the app at
// `.`, when a crew's wakes keep failing. The report ID derives from the crew and pull epoch, so a
// repeat stores nothing new. The sender is the reserved `coordination-kit/watchdog`.
import { type Layout, rootApp } from "../../core/configuration/layout.ts";
import { crewLead } from "../../registry/crews.ts";
import { readRegistry } from "../../registry/store.ts";
import type { Store } from "../db.ts";
import { WATCHDOG_ACTOR } from "../sessions/identity.ts";
import { messageRow, waitingRows } from "./messages.ts";
import { derivedId, storeNotice } from "./notices.ts";

/** Counted failed or refused wakes since the crew's last inbox read that trigger one report. */
const WAKE_FAILURE_THRESHOLD = 3;
const WAKE_FAILURE_REPORT = "wake-failure-report";
const LISTED = 20;

/**
 * The crew that receives wake failure reports: the default crew of the app at `.` (its only crew,
 * or its `defaultCrew`). Null when no single app is at `.` or that crew has no session; a registry
 * that cannot be read propagates.
 */
export function workspaceCoordinator(layout: Layout): string | null {
  const app = rootApp(layout);
  if (app === null) {
    return null;
  }
  const crew = layout.config.apps[app]!.defaultCrew;
  return crewLead(readRegistry(layout), crew) === undefined ? null : crew;
}

function listed(ids: readonly string[]): string {
  const shown = ids.slice(0, LISTED).join(", ");
  return ids.length > LISTED ? `${shown} and ${ids.length - LISTED} more` : shown;
}

/**
 * The report ID for one crew and pull epoch: the event key of its last inbox read, null before the
 * first. A key, unlike a sequence number, is the same after `store prune`.
 */
export function wakeFailureReportId(crew: string, readKey: string | null): string {
  return derivedId(WAKE_FAILURE_REPORT, crew, readKey ?? "unread");
}

/**
 * Store one report to the coordinator once `crew` reaches the failure threshold in its current
 * pull epoch. Returns the coordinator when this call stored the report. Runs in the caller's
 * transaction.
 */
export function reportWakeFailures(store: Store, layout: Layout, crew: string): string | null {
  const row = store.index.get("wake_failures", [crew]);
  if (row === undefined || Number(row.count) < WAKE_FAILURE_THRESHOLD) {
    return null;
  }
  const id = wakeFailureReportId(crew, (row.read_key as string | null | undefined) ?? null);
  if (messageRow(store, id) !== undefined) {
    return null;
  }
  const coordinator = workspaceCoordinator(layout);
  if (coordinator === null || coordinator === crew) {
    return null;
  }
  const wakes = JSON.parse(row.wakes as string) as string[];
  const unread = waitingRows(store, crew, ["sent"]).map((message) => message.id as string);
  const header =
    `Wakes for ${crew} keep failing: ${Number(row.count)} refused or failed wakes since its ` +
    "last inbox read.";
  const body = [
    header,
    `Wakes: ${listed(wakes)}.`,
    `Unread messages: ${unread.length === 0 ? "none" : listed(unread)}.`,
    "Check the crew's sessions, then have it read its inbox.",
  ].join("\n");
  const notice = {
    body,
    fallback: header,
    id,
    links: [
      { kind: "event-kind", ref: WAKE_FAILURE_REPORT },
      { kind: "crew", ref: crew },
      ...wakes.map((ref) => ({ kind: "wake", ref })),
      ...unread.slice(0, LISTED).map((ref) => ({ kind: "message", ref })),
    ],
    to: coordinator,
  };
  const stored = storeNotice(store, WATCHDOG_ACTOR, notice);
  return stored ? coordinator : null;
}
