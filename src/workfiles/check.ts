// `check` validates one app's area index tables and docs/work front matter.
// Findings name the file, line and rule without echoing matched private text.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ROLE_KEY_PATTERN } from "../core/address.ts";
import { WORK_ID } from "../core/ids.ts";
import { type PrivateText, privateText } from "../core/privateText.ts";
import { parseDecisions } from "./decisions.ts";
import {
  type AreaFile,
  CONVENTION_FILE,
  DESIGN_DIR,
  field,
  fieldIds,
  type FrontMatterValue,
  OPTIONAL_FIELDS,
  readAreaIndexes,
  readWorkFiles,
  REQUIRED_FIELDS,
  STATUSES,
  WORK_DIR,
  type WorkFile,
} from "./files.ts";
import { ownerAddress, type OwnerApp } from "./owner.ts";

export type FindingCode =
  | "decision-invalid"
  | "design-unknown"
  | "field-invalid"
  | "field-missing"
  | "field-unknown"
  | "front-matter-invalid"
  | "front-matter-missing"
  | "home-path"
  | "host-name"
  | "id-duplicate"
  | "id-invalid"
  | "id-mismatch"
  | "index-area-mismatch"
  | "index-duplicate"
  | "index-id-mismatch"
  | "index-link-unresolved"
  | "session-uuid"
  | "status-invalid"
  | "supersedes-missing"
  | "unindexed"
  | "work-dir-missing";

export interface Finding {
  readonly path: string;
  readonly line?: number;
  readonly code: FindingCode;
  readonly message: string;
}

interface WorkCheck {
  readonly ok: boolean;
  readonly workItems: number;
  readonly designAreas: number;
  readonly findings: readonly Finding[];
}

const PRIVATE_TEXT_MESSAGES: Readonly<Record<PrivateText, string>> = {
  "home-path": "contains a home-directory absolute path",
  "host-name": "contains this machine's host name",
  "session-uuid": "contains a session UUID pattern",
};
const KNOWN_FIELDS: ReadonlySet<string> = new Set([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);

/**
 * Why a work file's `owner` is invalid, or null: it must be an address, `APP` or `APP/ROLE`, and
 * with the app known, name one of its roles.
 */
function ownerProblem(owner: FrontMatterValue, app: OwnerApp | undefined): string | null {
  if (typeof owner !== "string" || !ROLE_KEY_PATTERN.test(owner)) {
    return "owner must be an address: APP or APP/ROLE";
  }
  if (app !== undefined && ownerAddress(app, owner) === null) {
    return `owner must name one role of ${app.id}: ${app.id}/ROLE, or ${app.id} for a single-role app`;
  }
  return null;
}

function frontMatterFindings(file: WorkFile, app: OwnerApp | undefined): Finding[] {
  const { path } = file;
  if (file.frontMatter === null) {
    return [{ code: "front-matter-missing", message: "does not open with ---", path }];
  }
  const findings: Finding[] = file.frontMatter.problems.map((problem) => ({
    code: "front-matter-invalid",
    message: problem,
    path,
  }));
  const { fields } = file.frontMatter;
  for (const key of REQUIRED_FIELDS) {
    const value = fields[key];
    if (value === undefined) {
      findings.push({ code: "field-missing", message: `${key} is required`, path });
    } else if (typeof value !== "string" || value === "") {
      findings.push({ code: "field-invalid", message: `${key} must be a non-empty value`, path });
    }
  }
  for (const key of Object.keys(fields)
    .filter((name) => !KNOWN_FIELDS.has(name))
    .sort()) {
    findings.push({ code: "field-unknown", message: `${key} is not a work-file field`, path });
  }
  const approved = fields.approved;
  if (approved !== undefined && (typeof approved !== "string" || approved === "")) {
    findings.push({ code: "field-invalid", message: "approved must be a non-empty value", path });
  }
  const aiReview = fields["ai-review"];
  if (aiReview !== undefined && aiReview !== "required" && aiReview !== "off") {
    findings.push({ code: "field-invalid", message: "ai-review must be required or off", path });
  }
  const related = fields.related;
  if (related !== undefined && (typeof related === "string" || related.some((id) => id === ""))) {
    findings.push({ code: "field-invalid", message: "related must be a list of IDs", path });
  }
  const supersedes = fields.supersedes;
  if (
    supersedes !== undefined &&
    (typeof supersedes === "string"
      ? supersedes === ""
      : supersedes.length === 0 || supersedes.some((id) => id === ""))
  ) {
    findings.push({
      code: "field-invalid",
      message: "supersedes must be an ID or a list of IDs",
      path,
    });
  }
  const owner = fields.owner === undefined ? null : ownerProblem(fields.owner, app);
  if (owner !== null) {
    findings.push({ code: "field-invalid", message: owner, path });
  }
  for (const problem of parseDecisions(file.text).problems) {
    findings.push({ code: "decision-invalid", line: problem.line, message: problem.reason, path });
  }
  const id = field(file, "id");
  if (id !== undefined && id !== "") {
    if (!WORK_ID.test(id)) {
      findings.push({
        code: "id-invalid",
        message: "id must be a prefix and a zero-padded sequence, such as ck-0001",
        path,
      });
    }
    if (id !== file.stem) {
      findings.push({ code: "id-mismatch", message: `id ${id} differs from the file name`, path });
    }
  }
  const status = field(file, "status");
  if (status !== undefined && status !== "" && !(STATUSES as readonly string[]).includes(status)) {
    findings.push({
      code: "status-invalid",
      message: `status must be one of ${STATUSES.join(", ")}`,
      path,
    });
  }
  return findings;
}

/**
 * The front-matter and field findings of one work file, the rules `work sync` applies before it
 * shares an item: front matter, required and known fields, `owner`, `id` and `status`.
 */
export function workFileFieldFindings(file: WorkFile, app: OwnerApp): Finding[] {
  return frontMatterFindings(file, app).filter((finding) => finding.code !== "decision-invalid");
}

function privacyFindings(hostname: string, path: string, text: string): Finding[] {
  return text.split("\n").flatMap((line, index) =>
    privateText(hostname, line).map((code) => ({
      code,
      line: index + 1,
      message: PRIVATE_TEXT_MESSAGES[code],
      path,
    })),
  );
}

/**
 * The findings `check` reports for one work file on its own: front matter, fields, decision lines
 * and private text. Index, design-area and cross-file rules need the whole checkout.
 */
export function workFileFindings(hostname: string, file: WorkFile, app?: OwnerApp): Finding[] {
  return [...frontMatterFindings(file, app), ...privacyFindings(hostname, file.path, file.text)];
}

function idFindings(files: readonly WorkFile[]): Finding[] {
  const byId = new Map<string, WorkFile[]>();
  for (const file of files) {
    const id = field(file, "id");
    if (id !== undefined && id !== "") {
      byId.set(id, [...(byId.get(id) ?? []), file]);
    }
  }
  const findings: Finding[] = [];
  for (const [id, holders] of byId) {
    if (holders.length > 1) {
      for (const file of holders) {
        findings.push({
          code: "id-duplicate",
          message: `id ${id} is also used by ${holders
            .filter((other) => other !== file)
            .map((other) => other.path)
            .join(", ")}`,
          path: file.path,
        });
      }
    }
  }
  for (const file of files) {
    for (const target of fieldIds(file.frontMatter?.fields.supersedes)) {
      if (!byId.has(target)) {
        findings.push({
          code: "supersedes-missing",
          message: `supersedes ${target}, which is not a work item`,
          path: file.path,
        });
      }
    }
    const design = field(file, "design");
    if (design !== undefined && design !== "" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(design)) {
      findings.push({
        code: "field-invalid",
        message: "design must name an area",
        path: file.path,
      });
    }
  }
  return findings;
}

function indexFindings(
  hostname: string,
  root: string,
  designs: readonly AreaFile[],
  indexes: readonly AreaFile[],
  files: readonly WorkFile[],
): Finding[] {
  const displayed = (value: string) =>
    privateText(hostname, value).length > 0 ? "[private text]" : value;
  const findings: Finding[] = [];
  const areas = new Set(designs.map((design) => design.area));
  const separateIndexes = new Set(indexes);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const indexed = new Map<string, { path: string; line: number; area: string }[]>();
  for (const index of indexes) {
    if (!areas.has(index.area)) {
      findings.push({
        code: "design-unknown",
        message: `index area has no ${DESIGN_DIR}/${index.area}.md`,
        path: index.path,
      });
    }
  }
  for (const index of [...designs, ...indexes]) {
    for (const row of index.rows) {
      const at = { line: row.line, path: row.path };
      const target = displayed(row.target);
      if (row.resolved === null) {
        findings.push({
          ...at,
          code: "index-link-unresolved",
          message: `link ${target} is outside this repository`,
        });
        continue;
      }
      if (!existsSync(join(root, row.resolved))) {
        findings.push({
          ...at,
          code: "index-link-unresolved",
          message: `link ${target} does not resolve`,
        });
        continue;
      }
      const file = byPath.get(row.resolved);
      if (file === undefined) {
        if (separateIndexes.has(index)) {
          findings.push({
            ...at,
            code: "index-link-unresolved",
            message: `link ${target} does not name a work item`,
          });
        }
        continue;
      }
      indexed.set(file.path, [...(indexed.get(file.path) ?? []), { ...at, area: index.area }]);
      const id = field(file, "id");
      if (id !== undefined && row.id !== id) {
        findings.push({
          ...at,
          code: "index-id-mismatch",
          message: `row ID ${displayed(row.id)} differs from the linked item's id ${displayed(id)}`,
        });
      }
    }
  }
  for (const file of files) {
    const rows = indexed.get(file.path) ?? [];
    const design = field(file, "design");
    if (design !== undefined && design !== "" && !areas.has(design)) {
      findings.push({
        code: "design-unknown",
        message: `design ${design} has no ${DESIGN_DIR}/${design}.md`,
        path: file.path,
      });
    }
    if (rows.length === 0) {
      findings.push({
        code: "unindexed",
        message: "is not listed in any design index table",
        path: file.path,
      });
      continue;
    }
    if (rows.length > 1) {
      for (const row of rows) {
        findings.push({
          code: "index-duplicate",
          line: row.line,
          message: `${file.path} is indexed more than once`,
          path: row.path,
        });
      }
    }
    for (const row of rows) {
      if (design !== undefined && design !== "" && areas.has(design) && row.area !== design) {
        findings.push({
          code: "index-area-mismatch",
          line: row.line,
          message: `${file.path} has design ${design} but is indexed in ${row.area}`,
          path: row.path,
        });
      }
    }
  }
  return findings;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Path, line, code and message in code-point order, the same under every locale. */
function order(left: Finding, right: Finding): number {
  return (
    compare(left.path, right.path) ||
    (left.line ?? 0) - (right.line ?? 0) ||
    compare(left.code, right.code) ||
    compare(left.message, right.message)
  );
}

/**
 * Check the work files, area index tables, design files and convention document under `root`. With
 * `app`, each `owner` must also name one of its roles, and index links to the repository's blob
 * URLs name its default branch. `hostname`, this machine's host name, is private text like a
 * home-directory path or a UUID.
 */
export function checkWork(
  hostname: string,
  root: string,
  app?: OwnerApp & { readonly branch: string },
): WorkCheck {
  const findings: Finding[] = [];
  if (!existsSync(join(root, WORK_DIR))) {
    findings.push({ code: "work-dir-missing", message: "does not exist", path: WORK_DIR });
  }
  const files = readWorkFiles(root);
  // Without an app, a bare checkout's links name `main`.
  const { designs, indexes } = readAreaIndexes(root, app?.branch ?? "main");
  for (const file of files) {
    findings.push(...workFileFindings(hostname, file, app));
  }
  const convention = join(WORK_DIR, CONVENTION_FILE);
  if (existsSync(join(root, convention))) {
    const text = readFileSync(join(root, convention), "utf8");
    findings.push(...privacyFindings(hostname, convention, text));
  }
  for (const area of [...designs, ...indexes]) {
    findings.push(...privacyFindings(hostname, area.path, area.text));
  }
  findings.push(...idFindings(files), ...indexFindings(hostname, root, designs, indexes, files));
  findings.sort(order);
  return {
    designAreas: designs.length,
    findings,
    ok: findings.length === 0,
    workItems: files.length,
  };
}
