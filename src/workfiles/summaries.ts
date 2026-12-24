// The topic summaries of an app's closed work, `docs/summaries/*.md`, and their index README.md,
// whose `covers` names every work item they replaced.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_FILE_NAME, type SummaryLimits } from "../core/configuration/config.ts";
import { WORK_ID, WORK_ID_SOURCE } from "../core/ids.ts";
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

/** The `covers` of the index text; empty without a value. */
function coversOf(text: string): string {
  const covers = parseFrontMatter(text)?.fields.covers;
  return typeof covers === "string" ? covers : "";
}

/** The work IDs of a list such as `ck-0001 to ck-0004, ck-0009`; null when an entry is invalid. */
export function parseIds(list: string): Set<string> | null {
  const ids = list.split(",").map(rangeIds);
  return ids.includes(null) ? null : new Set(ids.flatMap((entry) => entry ?? []));
}

/** The work IDs the index text covers; null when it has no valid `covers`. */
export function parseCovers(text: string): Set<string> | null {
  return parseIds(coversOf(text));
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

/** The work IDs covered by the summaries under `root`; empty without an index, null if it is invalid. */
export function coveredIds(root: string): Set<string> | null {
  const index = join(root, SUMMARY_DIR, SUMMARY_INDEX);
  return existsSync(index) ? parseCovers(readFileSync(index, "utf8")) : new Set();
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

const SECTIONS = ["Current state", "Decisions", "Limits"];
const CITED = new RegExp(`\\b${WORK_ID_SOURCE}\\b`, "gu");

/** The work IDs a summary cites. */
export const citedIds = (text: string): string[] => text.match(CITED) ?? [];

/** The title of a summary; empty without one. */
export function summaryTitle(text: string): string {
  const title = parseFrontMatter(text)?.fields.title;
  return typeof title === "string" ? title : "";
}

/** The file name of a summary: its title in lowercase with dashes. */
const fileName = (title: string) =>
  `${title
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")}.md`;

/** The first departure of a summary's body from the format, null when it has none. */
function bodyProblem(directory: string, text: string): string | null {
  const [, ...sections] = text.split(/^## /mu);
  const order = sections.map((section) => SECTIONS.indexOf(section.split("\n", 1)[0]!.trim()));
  if (sections.length === 0 || order.some((at, index) => at <= (order[index - 1] ?? -1))) {
    return `its sections must be ${SECTIONS.map((name) => `## ${name}`).join(", ")}, in this order`;
  }
  for (const [index, section] of sections.entries()) {
    const name = SECTIONS[order[index]!]!;
    const body = section.slice(section.indexOf("\n") + 1).trim();
    if (body === "") {
      return `${name} is empty: leave it out`;
    }
    const uncited =
      order[index] === 0
        ? undefined
        : body
            .split(/^- /mu)
            .slice(1)
            .find((bullet) => citedIds(bullet).length === 0 && !bullet.includes("]("));
    if (uncited !== undefined) {
      const start = uncited.split("\n", 1)[0]!.slice(0, 60);
      return `a bullet of ${name} cites neither a work ID nor a link: ${start}`;
    }
  }
  const broken = [...text.matchAll(/\]\(<?([^\s)>]+)/gu)]
    .map(([, link = ""]) => link.replace(/[#?].*$/u, ""))
    .find(
      (link) =>
        link !== "" && !/^[a-z][a-z0-9+.-]*:/iu.test(link) && !existsSync(join(directory, link)),
    );
  return broken === undefined ? null : `links to ${broken}, which does not exist`;
}

function fieldProblem(name: string, text: string): string | null {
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
  const expected = fileName(front.fields.title as string);
  if (name !== expected) {
    return `its title gives the file name ${expected}`;
  }
  return DATE.test(front.fields.updated as string) ? null : "updated must be a date, YYYY-MM-DD";
}

/** What is wrong with the index, whose text is undefined when it does not exist; null if valid. */
function indexProblem(index: string | undefined): string | null {
  if (index === undefined) {
    return "does not exist";
  }
  if (parseCovers(index) !== null) {
    return null;
  }
  const invalid = coversOf(index)
    .split(",")
    .find((entry) => entry.trim() !== "" && rangeIds(entry) === null);
  const rule = "covers must list work IDs and ranges, such as ck-0001 to ck-0040, ck-0042";
  return invalid === undefined ? rule : `${JSON.stringify(invalid.trim())} is invalid: ${rule}`;
}

/** Write the index: `covers` and a link to each summary with its read-when. */
export function writeIndex(covers: ReadonlySet<string>, root: string): void {
  const rows = summaryFiles(root).map((name) => {
    const fields = parseFrontMatter(readFileSync(join(root, SUMMARY_DIR, name), "utf8"))?.fields;
    return `- [${String(fields?.title ?? name)}](${name}): ${String(fields?.["read-when"] ?? "")}`;
  });
  mkdirSync(join(root, SUMMARY_DIR), { recursive: true });
  writeFileSync(
    join(root, SUMMARY_DIR, SUMMARY_INDEX),
    `---\ncovers: ${formatCovers(covers)}\n---\n\n# Summaries\n${
      rows.length === 0 ? "" : `\nEach link says when to read it.\n\n${rows.join("\n")}\n`
    }`,
  );
}

/** Set `updated` in the front matter of a summary; a text without front matter stays as it is. */
export function stampUpdated(date: string, text: string): string {
  const [, front, rest] = /^(---\n[\s\S]*?)(\n---(?:\n|$)[\s\S]*)$/u.exec(text) ?? [];
  if (front === undefined) {
    return text;
  }
  const kept = front.split("\n").filter((line) => !line.startsWith("updated:"));
  return `${[...kept, `updated: ${date}`].join("\n")}${rest}`;
}

interface SummarySizes {
  readonly files: readonly { readonly path: string; readonly size: number }[];
  readonly total: number;
}

/** The size in bytes of each summary under `root` and of all of them, without the index. */
export function summarySizes(root: string): SummarySizes {
  const files = summaryFiles(root).map((name) => {
    const path = join(SUMMARY_DIR, name);
    return { path, size: statSync(join(root, path)).size };
  });
  return { files, total: files.reduce((sum, { size }) => sum + size, 0) };
}

const kilobytes = (bytes: number) => (bytes / 1024).toFixed(1);

/** The share of a limit from which the summaries count as close to it. */
const NEAR_LIMIT = 0.8;

/** Each limit the summaries have nearly reached; one they exceed is a finding. */
export function summaryWarnings(
  limits: SummaryLimits,
  { files, total }: SummarySizes,
): SummaryWarning[] {
  const near = (bytes: number, maxKB: number) =>
    bytes >= maxKB * 1024 * NEAR_LIMIT && bytes <= maxKB * 1024;
  return [
    ...files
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

/** Each limit the summaries exceed. */
export function summarySizeFindings(
  limits: SummaryLimits,
  { files, total }: SummarySizes,
): SummaryFinding[] {
  return [
    ...files
      .filter(({ size }) => size > limits.maxFileKB * 1024)
      .map(({ path, size }) => ({
        code: "summary-too-large" as const,
        message: `is ${kilobytes(size)} KB; maxFileKB is ${limits.maxFileKB}`,
        path,
      })),
    ...(total > limits.maxTotalKB * 1024
      ? [
          {
            code: "summaries-too-large" as const,
            message: `the summaries are ${kilobytes(total)} KB; maxTotalKB is ${limits.maxTotalKB}`,
            path: SUMMARY_DIR,
          },
        ]
      : []),
  ];
}

/** That `docs/README.md` exists and does not link the index of the summaries. */
export function mainIndexFindings(root: string): SummaryFinding[] {
  const path = join("docs", "README.md");
  return existsSync(join(root, path)) &&
    !readFileSync(join(root, path), "utf8").includes("summaries/README.md)")
    ? [
        {
          code: "summary-unlisted",
          message: `does not link ${join(SUMMARY_DIR, SUMMARY_INDEX)}`,
          path,
        },
      ]
    : [];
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
    : undefined;
  const invalid = indexProblem(index);
  if (invalid !== null) {
    findings.push({ code: "summary-index-invalid", message: invalid, path: indexPath });
  }
  for (const name of summaryFiles(root)) {
    const path = join(SUMMARY_DIR, name);
    const text = readFileSync(join(root, path), "utf8");
    const problem = fieldProblem(name, text) ?? bodyProblem(join(root, SUMMARY_DIR), text);
    if (problem !== null) {
      findings.push({ code: "summary-invalid", message: problem, path });
    }
    if (index?.includes(`](${name})`) !== true) {
      findings.push({ code: "summary-unlisted", message: `is not linked in ${indexPath}`, path });
    }
  }
  return [
    ...findings,
    ...mainIndexFindings(root),
    ...summarySizeFindings(limits, summarySizes(root)),
  ];
}
