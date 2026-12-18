// The `status --format markdown` digest: per app, items under Done, In progress, New,
// Outstanding and Waiting on the user. Each item appears under exactly one heading. A store-only
// report has only the store sections.
import type { StatusItem, StatusReport, StoreStatusReport } from "./collect.ts";
import type { DerivedStatus } from "./derive.ts";

const DIGEST_HEADINGS = [
  "Done",
  "In progress",
  "New",
  "Outstanding",
  "Waiting on the user",
] as const;
type DigestHeading = (typeof DIGEST_HEADINGS)[number];

const BY_STATUS: Readonly<Record<DerivedStatus, DigestHeading>> = {
  approved: "Outstanding",
  cancelled: "Done",
  declined: "Done",
  deployed: "Done",
  done: "Done",
  "in-progress": "In progress",
  landed: "In progress",
  proposed: "Waiting on the user",
  requested: "New",
  superseded: "Done",
};

/** Waiting on the user first (proposed, or a pending question), then by derived status. */
function digestHeading(item: StatusItem): DigestHeading {
  return item.waitingOnUser ? "Waiting on the user" : BY_STATUS[item.status];
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

function inline(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function line(item: StatusItem): string {
  const details: string[] = [item.status];
  if (item.replacement !== null) {
    details.push(`replaced by ${item.replacement}`);
  }
  if (item.delivery.landing !== null) {
    const { rule, sha } = item.delivery.landing;
    details.push(
      rule === "done-flip" || rule === "recorded-merge"
        ? `landed ${short(sha)}`
        : `${rule} citation ${short(sha)}`,
    );
  }
  if (item.delivery.deployed !== null) {
    const { at, tag } = item.delivery.deployed;
    details.push(`released ${tag} ${at}`);
  } else if (item.deliveryEvidence === "source") {
    details.push("source published and verified");
  } else if (item.workFile?.shipment != null) {
    const shipment = item.workFile.shipment;
    details.push(item.deliveryVerified === true ? `${shipment} verified` : `shipment ${shipment}`);
  } else if (item.deliveryEvidence === "deployed") {
    details.push("deployed");
  }
  if (item.delivery.heuristicDeployment !== null) {
    details.push(`release includes citation ${short(item.delivery.heuristicDeployment.sha)}`);
  }
  if (item.blocked) {
    details.push(`blocked${item.owner === null ? "" : ` on ${item.owner}`}`);
  }
  if (item.workFile === null && item.store !== null) {
    details.push("work file unavailable");
  }
  const title = inline(item.title ?? "");
  const marker = item.deliveryVerified === false ? " (unverified)" : "";
  return `- ${item.id}${title === "" ? "" : `: ${title}`}${marker} (${details.join("; ")})`;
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

/** The digest of `report`, grouped per app under the five headings. */
export function renderMarkdown(
  report: StatusReport | StoreStatusReport,
  summarizeClosedGaps = true,
): string {
  const out: string[] = ["# Status", ""];
  const { filters } = report;
  const applied = [
    `scope ${filters.address ?? "all"}`,
    ...(filters.since === null ? [] : [`since ${filters.since}`]),
    ...(filters.states.length === 0 ? [] : [`state ${filters.states.join(", ")}`]),
    ...(filters.audit ? ["audit"] : []),
  ];
  out.push(`Filters: ${applied.join("; ")}.`, "");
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
  if ("storeOnly" in report) {
    return `${out.join("\n").trimEnd()}\n`;
  }
  section(
    out,
    "Requests without a work file",
    fromStore(
      report.unmatchedRequests.map(
        ({ id, owner, state, summary, work }) =>
          `- ${id} (${owner}, ${state}) ${inline(summary)}${work.length === 0 ? "" : ` [${work.join(", ")}]`}`,
      ),
    ),
  );
  if (filters.since !== null) {
    const timed = ({ app, at, id }: StatusReport["recentActivity"][number]) =>
      `- ${app}:${id} ${at}`;
    section(out, "Recent activity", report.recentActivity.map(timed));
    section(out, "Recent completions", report.recentCompletions.map(timed));
  }
  for (const app of report.apps) {
    out.push(`## ${app.app}`, "");
    if (app.status === "unavailable") {
      out.push(`Unavailable: ${app.reason ?? "unknown"}.`, "");
    }
    const items = report.items.filter((item) => item.app === app.app);
    const gap = (item: StatusItem) =>
      item.status === "done" &&
      item.deliveryVerified === false &&
      !item.waitingOnUser &&
      !item.blocked;
    const summarizeGaps = summarizeClosedGaps && filters.states.length === 0 && !filters.audit;
    const visible = summarizeGaps ? items.filter((item) => !gap(item)) : items;
    const gapCount = items.length - visible.length;
    if (gapCount > 0) {
      out.push(`Closed evidence gaps (${gapCount}). Use \`--state unverified\` to list them.`, "");
    }
    for (const heading of DIGEST_HEADINGS) {
      const under = visible.filter((item) => digestHeading(item) === heading);
      out.push(`### ${heading}`, "", ...(under.length === 0 ? ["None."] : under.map(line)), "");
    }
  }
  const reported = new Set(report.apps.map(({ app }) => app));
  const unconfigured = report.items.filter((item) => !reported.has(item.app));
  if (unconfigured.length > 0 && report.filters.address === null) {
    section(
      out,
      "Work recorded for unconfigured apps",
      unconfigured.map((item) => line({ ...item, id: `${item.app}:${item.id}` })),
    );
  }
  return `${out.join("\n").trimEnd()}\n`;
}
