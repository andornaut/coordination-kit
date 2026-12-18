// The `status --format text` digest: whether wakes are paused, then the store sections: pending
// questions, unread originals, active holds and any stale channel servers.
import type { StatusReport } from "./collect.ts";

function inline(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function sourceLine(name: string, state: { status: string; reason?: string }): string | null {
  if (state.status === "available") {
    return null;
  }
  return `- ${name}: ${state.status}${state.reason === undefined ? "" : ` (${state.reason})`}`;
}

function section(out: string[], heading: string, lines: readonly string[]): void {
  out.push(`## ${heading}`, "", ...(lines.length === 0 ? ["None."] : lines), "");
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
      report.pendingQuestions.flatMap(({ codex, id, options, role, title, work }) => [
        `- ${id} (${role}${work === null ? "" : `, ${work}`}) ${inline(title)}`,
        ...(codex === undefined
          ? []
          : [
              `  - Codex thread ${codex.thread}`,
              ...(options ?? []).map(({ description, label }, index) => {
                const detail = description === undefined ? "" : ` (${inline(description)})`;
                return `  - Option ${index + 1}. ${inline(label)}${detail}`;
              }),
            ]),
      ]),
    ),
  );
  section(
    out,
    report.store.status === "available"
      ? `Unread originals (${report.unread.length})`
      : "Unread originals",
    fromStore(
      report.unread.map(
        ({ id, to, wake }) =>
          `- ${id} (${to}) ${wake.outcome}${wake.reason === null ? "" : ` (${wake.reason})`}. ${wake.nextAction}.`,
      ),
    ),
  );
  section(
    out,
    "Active holds",
    fromStore(
      report.activeHolds.map(
        ({ id, reason, role, scope }) =>
          `- ${id} (${role ?? "owner unknown"}, ${scope}) ${inline(reason)}`,
      ),
    ),
  );
  if (report.staleChannels.length > 0) {
    section(
      out,
      "Stale channel servers",
      report.staleChannels.map(
        ({ at, role }) => `- ${role} ${at}: reconnect its channel (/mcp) or restart the session.`,
      ),
    );
  }
  return `${out.join("\n").trimEnd()}\n`;
}
