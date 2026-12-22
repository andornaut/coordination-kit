// The text form of `status`: whether wakes are paused, then the store sections: pending
// questions, unread messages and any stale wake servers.
import { senderName } from "../core/address.ts";
import { oneLine } from "../core/cli/text.ts";
import type { StatusReport } from "./collect.ts";

function sourceLine(name: string, state: { status: string; reason?: string }): string | null {
  if (state.status === "available") {
    return null;
  }
  return `- ${name}: ${state.status}${state.reason === undefined ? "" : ` (${state.reason})`}`;
}

function section(out: string[], heading: string, lines: readonly string[]): void {
  out.push(`## ${heading}`, "", ...(lines.length === 0 ? ["None."] : lines), "");
}

/** The wake of an unread message; nothing when none is recorded, as after a send for later. */
function wakeText({ outcome, reason }: StatusReport["unread"][number]["wake"]): string {
  if (outcome === "accepted") {
    return ", woken";
  }
  return outcome === "unknown"
    ? ""
    : `, wake ${outcome}${reason === null ? "" : ` (${oneLine(reason)})`}`;
}

/** The digest of `report`. */
export function renderText(report: StatusReport): string {
  const out: string[] = ["# Status", ""];
  out.push(`Scope: ${report.filters.address ?? "all"}.`, "");
  if (report.wakes.paused) {
    out.push("Wakes are paused.", "");
  }
  const store = report.store.status === "absent" ? null : sourceLine("Store", report.store);
  const sources = store === null ? [] : [store];
  if (sources.length > 0) {
    out.push("Sources not fully read:", "", ...sources, "");
  }
  const fromStore = (lines: readonly string[]) =>
    report.store.status === "unavailable" ? ["Unavailable."] : lines;
  section(
    out,
    "Recorded pending questions",
    fromStore(
      report.pendingQuestions.flatMap(({ codex, crew, id, options, title, work }) => [
        `- ${id} (${crew}${work === null ? "" : `, ${work}`}) ${oneLine(title)}`,
        ...(codex === undefined
          ? []
          : [
              ...(options ?? []).map(({ description, label }, index) => {
                const detail = description === undefined ? "" : ` (${oneLine(description)})`;
                return `  - Option ${index + 1}. ${oneLine(label)}${detail}`;
              }),
            ]),
      ]),
    ),
  );
  section(
    out,
    report.store.status === "available"
      ? `Unread messages (${report.unread.length})`
      : "Unread messages",
    fromStore(
      report.unread.map(
        (message) =>
          `- ${message.id} from ${senderName(message)} to ${message.session ?? message.to}${wakeText(message.wake)}`,
      ),
    ),
  );
  if (report.staleServers.length > 0) {
    section(
      out,
      "Stale wake servers",
      report.staleServers.map(
        ({ at, session }) => `- ${session} ${at}: reconnect its wake server (/mcp) or restart it.`,
      ),
    );
  }
  return `${out.join("\n").trimEnd()}\n`;
}
