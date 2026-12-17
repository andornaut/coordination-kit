// A proposed item's work file: the standard work-file form `check` validates, with the item's
// row in its design area's work index. `work ready` accepts any valid work file for the item.
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { writeDurable } from "../core/files/durable.ts";
import type { ProjectTask } from "../store/projects/tasks.ts";
import { ensure, ReasonedStoreError, StoreError } from "../store/types.ts";
import { workFileFindings } from "../workfiles/check.ts";
import { field, parseFrontMatter, tableCells } from "../workfiles/files.ts";
import { workOwner } from "../workfiles/owner.ts";
import { type App, workFilePath } from "./apps.ts";

/** A design area name, as `check` accepts it in `design`. */
const AREA = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The design area of a proposed item's work file: `design`, else the area named like the owner's
 * role (`ROLE` of `APP/ROLE`, the app ID for a single-role app), the convention that resolves a
 * work file's owner from its `design`.
 */
export function taskDesign(record: ProjectTask, design?: string): string {
  const area = design ?? record.owner.split("/").at(-1)!;
  ensure(AREA.test(area), "invalid-design-area");
  return area;
}

/** A front-matter value that reads back as itself: quoted when it would parse as a list or quote. */
function scalar(value: string): string {
  return /^["'[]/u.test(value) ? `"${value}"` : value;
}

/** The standard work file of a started proposal. */
export function taskFile(app: App, record: ProjectTask, design: string): string {
  ensure(record.state !== "declined" && record.state !== "cancelled", "project-task-closed");
  const admission = record.approval ?? record.start;
  ensure(admission !== null, "project-task-not-started");
  // A recorded approval was the user's; otherwise starting the proposal approved it.
  const approver = record.approval === null ? admission.actor.role : "user";
  const dependencies = record.dependsOn.map((id) => (id.includes(":") ? id : `[${id}](${id}.md)`));
  return [
    "---",
    `id: ${record.id}`,
    `title: ${scalar(record.title)}`,
    "status: approved",
    `approved: ${approver}, ${admission.at.slice(0, 10)}`,
    `design: ${design}`,
    ...(app.roles.length > 1 ? [`owner: ${record.owner}`] : []),
    ...(record.aiReview === undefined ? [] : [`ai-review: ${record.aiReview}`]),
    "---",
    "",
    "## Scope",
    "",
    record.scope,
    "",
    "## Decisions",
    "",
    "None yet.",
    "",
    "## References",
    "",
    `- Design: [${design}](../design/${design}.md)`,
    ...(dependencies.length > 0 ? [`- Depends on: ${dependencies.join(", ")}`] : []),
    "",
    "## Verification",
    "",
    "<!-- Describe the checks and expected results. -->",
    "",
    "## Outcome",
    "",
    "<!-- Record exact-revision results and evidence when available. -->",
    "",
  ].join("\n");
}

const INDEX_HEADER = "| ID | Title | Link |";
const INDEX_RULE = "| --- | --- | --- |";

function isIndexHeader(line: string): boolean {
  const cells = tableCells(line);
  return cells.length === 3 && cells[0] === "ID" && cells[1] === "Title" && cells[2] === "Link";
}

/** `text` with `row` after the last row of its first work index table, or null without one. */
function withRow(text: string, row: string): string | null {
  const lines = text.split("\n");
  const header = lines.findIndex(isIndexHeader);
  if (header < 0) {
    return null;
  }
  let last = header;
  while (last + 1 < lines.length && tableCells(lines[last + 1]!).length > 0) {
    last += 1;
  }
  lines.splice(last + 1, 0, row);
  return lines.join("\n");
}

function regularText(path: string): string | null {
  if (!existsSync(path)) {
    return null;
  }
  ensure(lstatSync(path).isFile(), "project-work-file-unavailable");
  return readFileSync(path, "utf8");
}

export function ensureDirectory(path: string): void {
  if (existsSync(path)) {
    ensure(lstatSync(path).isDirectory(), "project-work-file-unavailable");
    return;
  }
  mkdirSync(path, { mode: 0o755 });
}

function areaTitle(area: string): string {
  const words = area.replace(/[._-]+/gu, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Add the item's row to its design area's work index under `appDir`, the app's directory in the
 * item's worktree, and return the index's path relative to it. The row goes into
 * `docs/work/index/<area>.md` when that file exists, else into the first work index table of
 * `docs/design/<area>.md`. Without either table, a new `docs/work/index/<area>.md` holds it when
 * `docs/work/index/` exists, else a `Work items` table appended to the design page, which is
 * created when missing.
 */
export function addIndexRow(appDir: string, design: string, record: ProjectTask): string {
  const title = record.title.replaceAll("|", "&#124;");
  const row = (link: string) => `| ${record.id} | ${title} | [${record.id}.md](${link}) |`;
  const table = (link: string) => [INDEX_HEADER, INDEX_RULE, row(link), ""].join("\n");
  const indexDir = join("docs", "work", "index");
  const indexPath = join(indexDir, `${design}.md`);
  const designPath = join("docs", "design", `${design}.md`);
  const write = (path: string, content: string, mode = 0o644) => {
    writeDurable(join(appDir, path), content, { mode });
    return path;
  };
  const index = regularText(join(appDir, indexPath));
  if (index !== null) {
    const next = withRow(index, row(`../${record.id}.md`));
    if (next !== null) {
      return write(indexPath, next, lstatSync(join(appDir, indexPath)).mode & 0o777);
    }
  }
  const page = regularText(join(appDir, designPath));
  const pageMode = page === null ? 0o644 : lstatSync(join(appDir, designPath)).mode & 0o777;
  const inPage = page === null ? null : withRow(page, row(`../work/${record.id}.md`));
  if (inPage !== null) {
    return write(designPath, inPage, pageMode);
  }
  if (index === null && existsSync(join(appDir, indexDir))) {
    ensure(lstatSync(join(appDir, indexDir)).isDirectory(), "project-work-file-unavailable");
    if (page === null) {
      write(designPath, `# ${areaTitle(design)}\n`);
    }
    return write(indexPath, `# ${areaTitle(design)} work items\n\n${table(`../${record.id}.md`)}`);
  }
  ensureDirectory(join(appDir, "docs", "design"));
  const base = page ?? `# ${areaTitle(design)}\n`;
  const separator = base.endsWith("\n\n") ? "" : base.endsWith("\n") ? "\n" : "\n\n";
  return write(
    designPath,
    `${base}${separator}## Work items\n\n${table(`../work/${record.id}.md`)}`,
    pageMode,
  );
}

/**
 * Refuse a candidate's work file that `check` would report on its own (`project-work-file-invalid`,
 * naming the finding codes), or that does not describe the proposal: its status must be `approved`
 * or `done` and its owner must resolve to the proposal's owner (`project-work-file-mismatch`). The
 * file's `id` must equal the item's ID, which `check` requires of the file name.
 */
export function checkTaskFile(app: App, record: ProjectTask, text: string): void {
  const file = {
    frontMatter: parseFrontMatter(text),
    path: workFilePath(app, record.id),
    stem: record.id,
    text,
  };
  const findings = workFileFindings(hostname(), file, app);
  if (findings.length > 0) {
    const codes = [...new Set(findings.map(({ code }) => code))].sort();
    throw new ReasonedStoreError("project-work-file-invalid", codes.join(", "));
  }
  const status = field(file, "status");
  if (
    (status !== "approved" && status !== "done") ||
    workOwner(app, file.frontMatter!.fields) !== record.owner
  ) {
    throw new StoreError("project-work-file-mismatch");
  }
}
