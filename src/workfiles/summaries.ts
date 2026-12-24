// The topic summaries of an app's closed work, `docs/summaries/*.md`, and their index README.md,
// whose `covers` names every work item they replaced.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_FILE_NAME, type SummaryLimits } from "../core/configuration/config.ts";
import { WORK_ID } from "../core/ids.ts";
import { parseFrontMatter } from "./files.ts";

export const SUMMARY_DIR = join("docs", "summaries");
/** The index of the summaries: their list and the work they cover. */
export const SUMMARY_INDEX = "README.md";
const SUMMARY_FIELDS = ["title", "read-when", "updated"] as const;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export type SummaryFindingCode =
  | "summaries-too-large"
  | "summary-index-invalid"
  | "summary-invalid"
  | "summary-too-large"
  | "summary-unlisted";

interface SummaryFinding {
  readonly path: string;
  readonly code: SummaryFindingCode;
  readonly message: string;
}

export interface SummaryWarning {
  readonly path: string;
  readonly code: "summaries-near-limit" | "summary-near-limit";
  readonly message: string;
}

interface Numbered {
  readonly prefix: string;
  readonly digits: string;
}

/** A work ID as its prefix, with the dash, and its digits. */
function numbered(id: string): Numbered {
  const at = id.lastIndexOf("-") + 1;
  return { digits: id.slice(at), prefix: id.slice(0, at) };
}

/** The most IDs one range may name, so a mistyped end cannot exhaust memory. */
const MAX_RANGE = 100_000;

/** The IDs of one entry, `ID` or `FIRST to LAST`; null when it is malformed. */
function rangeIds(entry: string): string[] | null {
  const [first = "", last = first, ...rest] = entry.trim().split(/\s+to\s+/u);
  if (rest.length > 0 || !WORK_ID.test(first) || !WORK_ID.test(last)) {
    return null;
  }
  const [from, to] = [numbered(first), numbered(last)];
  const count = Number(to.digits) - Number(from.digits) + 1;
  if (from.prefix !== to.prefix || count < 1 || count > MAX_RANGE) {
    return null;
  }
  return Array.from({ length: count }, (_, offset) => {
    const digits = String(Number(from.digits) + offset).padStart(from.digits.length, "0");
    return `${from.prefix}${digits}`;
  });
}

/** The work IDs the index text covers; null when it has no valid `covers`. */
export function parseCovers(text: string): Set<string> | null {
  const covers = parseFrontMatter(text)?.fields.covers;
  if (typeof covers !== "string" || covers === "") {
    return null;
  }
  const ids = covers.split(",").map(rangeIds);
  return ids.includes(null) ? null : new Set(ids.flatMap((entry) => entry ?? []));
}

/** Work IDs as the value of `covers`: ascending, with consecutive numbers as `FIRST to LAST`. */
export function formatCovers(ids: Iterable<string>): string {
  const sorted = [...new Set(ids)]
    .map((id) => ({ id, ...numbered(id) }))
    .sort(
      (left, right) =>
        (left.prefix < right.prefix ? -1 : left.prefix > right.prefix ? 1 : 0) ||
        Number(left.digits) - Number(right.digits),
    );
  const ranges: { first: string; last: string; prefix: string; end: number }[] = [];
  for (const { digits, id, prefix } of sorted) {
    const open = ranges.at(-1);
    if (open?.prefix === prefix && Number(digits) === open.end + 1) {
      open.last = id;
      open.end += 1;
    } else {
      ranges.push({ end: Number(digits), first: id, last: id, prefix });
    }
  }
  return ranges
    .map(({ first, last }) => (first === last ? first : `${first} to ${last}`))
    .join(", ");
}

/** The work IDs covered by the summaries under `root`; empty without a valid index. */
export function coveredIds(root: string): Set<string> {
  const index = join(root, SUMMARY_DIR, SUMMARY_INDEX);
  return (existsSync(index) ? parseCovers(readFileSync(index, "utf8")) : null) ?? new Set();
}

/** The summary files under `root`, without the index, in name order. */
export function summaryFiles(root: string): string[] {
  const directory = join(root, SUMMARY_DIR);
  return existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => name.endsWith(".md") && name !== SUMMARY_INDEX)
        .sort()
    : [];
}

function fieldProblem(text: string): string | null {
  const front = parseFrontMatter(text);
  if (front === null) {
    return "does not open with ---";
  }
  if (front.problems.length > 0) {
    return front.problems[0]!;
  }
  const missing = SUMMARY_FIELDS.find((key) => {
    const value = front.fields[key];
    return typeof value !== "string" || value === "";
  });
  if (missing !== undefined) {
    return `${missing} is required`;
  }
  return DATE.test(front.fields.updated as string) ? null : "updated must be a date, YYYY-MM-DD";
}

const kilobytes = (bytes: number) => (bytes / 1024).toFixed(1);

/** The share of a limit from which the summaries count as close to it. */
const NEAR_LIMIT = 0.8;

/** Each limit the summaries under `root` have nearly reached; one they exceed is a finding. */
export function summaryWarnings(limits: SummaryLimits, root: string): SummaryWarning[] {
  const near = (bytes: number, maxKB: number) =>
    bytes >= maxKB * 1024 * NEAR_LIMIT && bytes <= maxKB * 1024;
  const sizes = summaryFiles(root).map((name) => {
    const path = join(SUMMARY_DIR, name);
    return { path, size: statSync(join(root, path)).size };
  });
  const total = sizes.reduce((sum, { size }) => sum + size, 0);
  return [
    ...sizes
      .filter(({ size }) => near(size, limits.maxFileKB))
      .map(({ path, size }) => ({
        code: "summary-near-limit" as const,
        message:
          `is ${kilobytes(size)} of ${limits.maxFileKB} KB: ` +
          `split the topic, or raise summaries.maxFileKB in ${CONFIG_FILE_NAME}`,
        path,
      })),
    ...(near(total, limits.maxTotalKB)
      ? [
          {
            code: "summaries-near-limit" as const,
            message:
              `the summaries are ${kilobytes(total)} of ${limits.maxTotalKB} KB: ` +
              `raise summaries.maxTotalKB in ${CONFIG_FILE_NAME}`,
            path: SUMMARY_DIR,
          },
        ]
      : []),
  ];
}

/** What is wrong with the summaries under `root`; nothing without a summaries directory. */
export function summaryFindings(limits: SummaryLimits, root: string): SummaryFinding[] {
  if (!existsSync(join(root, SUMMARY_DIR))) {
    return [];
  }
  const findings: SummaryFinding[] = [];
  const indexPath = join(SUMMARY_DIR, SUMMARY_INDEX);
  const index = existsSync(join(root, indexPath))
    ? readFileSync(join(root, indexPath), "utf8")
    : "";
  if (parseCovers(index) === null) {
    findings.push({
      code: "summary-index-invalid",
      message: "covers must list work IDs and ranges, such as ck-0001 to ck-0040, ck-0042",
      path: indexPath,
    });
  }
  let total = 0;
  for (const name of summaryFiles(root)) {
    const path = join(SUMMARY_DIR, name);
    const text = readFileSync(join(root, path), "utf8");
    const size = Buffer.byteLength(text);
    total += size;
    const problem = fieldProblem(text);
    if (problem !== null) {
      findings.push({ code: "summary-invalid", message: problem, path });
    }
    if (size > limits.maxFileKB * 1024) {
      findings.push({
        code: "summary-too-large",
        message: `is ${kilobytes(size)} KB; maxFileKB is ${limits.maxFileKB}`,
        path,
      });
    }
    if (!index.includes(`](${name})`)) {
      findings.push({ code: "summary-unlisted", message: `is not linked in ${indexPath}`, path });
    }
  }
  if (total > limits.maxTotalKB * 1024) {
    findings.push({
      code: "summaries-too-large",
      message: `the summaries are ${kilobytes(total)} KB; maxTotalKB is ${limits.maxTotalKB}`,
      path: SUMMARY_DIR,
    });
  }
  return findings;
}
