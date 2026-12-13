// `work check` validates one repository's area index tables and docs/work front matter.
// Findings name the file, line and rule without echoing matched private text.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parseDecisions } from "./decisions.ts";
import {
  type AreaFile,
  CONVENTION_FILE,
  DESIGN_DIR,
  field,
  fieldIds,
  historicalShipmentBasis,
  OPTIONAL_FIELDS,
  readAreaIndexes,
  readWorkFiles,
  REQUIRED_FIELDS,
  SHIPMENT_PATHS,
  shipmentPath,
  STATUSES,
  UNAPPROVED_STATUSES,
  WORK_DIR,
  WORK_ID,
  type WorkFile,
} from "./files.ts";

export type FindingCode =
  | "decision-invalid"
  | "decision-unrecorded"
  | "decisions-unavailable"
  | "design-unknown"
  | "field-invalid"
  | "field-missing"
  | "field-unknown"
  | "front-matter-invalid"
  | "front-matter-missing"
  | "home-path"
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

/** `<prefix>-` and a zero-padded sequence of at least four digits, for example ck-0001. */
const ID_PATTERN = new RegExp(`^${WORK_ID}$`);
const HOME_PATH = /\/(?:home|Users)\/[A-Za-z0-9._-]+|(?<![\w.-])\/root(?=\/)/;
const SESSION_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
/** A registry role name, as `owner` names it. */
const ROLE_NAME = /^[a-z0-9][a-z0-9-]{0,63}(?:\/[a-z0-9][a-z0-9-]{0,63})?$/;
const KNOWN_FIELDS: ReadonlySet<string> = new Set([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);

function frontMatterFindings(file: WorkFile): Finding[] {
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
  const unapproved = typeof fields.status === "string" && UNAPPROVED_STATUSES.has(fields.status);
  for (const key of REQUIRED_FIELDS) {
    const value = fields[key];
    if (key === "approved" && unapproved && value === undefined) {
      continue;
    }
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
  const owner = fields.owner;
  if (owner !== undefined && (typeof owner !== "string" || !ROLE_NAME.test(owner))) {
    findings.push({ code: "field-invalid", message: "owner must be one registry role name", path });
  }
  if (fields.shipment !== undefined && shipmentPath(fields.shipment) === null) {
    findings.push({
      code: "field-invalid",
      message: `shipment must be one of ${SHIPMENT_PATHS.join(", ")}`,
      path,
    });
  }
  if (fields.historicalShipment !== undefined && historicalShipmentBasis(fields) === null) {
    findings.push({
      code: "field-invalid",
      message: "historicalShipment requires a non-empty scalar basis on a done work file",
      path,
    });
  }
  for (const problem of parseDecisions(file.text).problems) {
    findings.push({ code: "decision-invalid", line: problem.line, message: problem.reason, path });
  }
  const id = field(file, "id");
  if (id !== undefined && id !== "") {
    if (!ID_PATTERN.test(id)) {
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

function privacyFindings(path: string, text: string): Finding[] {
  const findings: Finding[] = [];
  text.split("\n").forEach((line, index) => {
    if (HOME_PATH.test(line)) {
      findings.push({
        code: "home-path",
        line: index + 1,
        message: "contains a home-directory absolute path",
        path,
      });
    }
    if (SESSION_UUID.test(line)) {
      findings.push({
        code: "session-uuid",
        line: index + 1,
        message: "contains a session UUID pattern",
        path,
      });
    }
  });
  return findings;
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

function displayIndexText(value: string): string {
  return HOME_PATH.test(value) || SESSION_UUID.test(value) ? "[private text]" : value;
}

function indexFindings(
  root: string,
  designs: readonly AreaFile[],
  indexes: readonly AreaFile[],
  files: readonly WorkFile[],
): Finding[] {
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
      const target = displayIndexText(row.target);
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
          message: `row ID ${displayIndexText(row.id)} differs from the linked item's id ${displayIndexText(id)}`,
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

/** Check `root`'s area index tables and direct work files against the convention. */
export function checkWork(root: string): WorkCheck {
  const findings: Finding[] = [];
  if (!existsSync(join(root, WORK_DIR))) {
    findings.push({ code: "work-dir-missing", message: "does not exist", path: WORK_DIR });
  }
  const files = readWorkFiles(root);
  const { designs, indexes } = readAreaIndexes(root);
  for (const file of files) {
    findings.push(...frontMatterFindings(file), ...privacyFindings(file.path, file.text));
  }
  const convention = join(WORK_DIR, CONVENTION_FILE);
  if (existsSync(join(root, convention))) {
    findings.push(...privacyFindings(convention, readFileSync(join(root, convention), "utf8")));
  }
  for (const area of [...designs, ...indexes]) {
    findings.push(...privacyFindings(area.path, area.text));
  }
  findings.push(...idFindings(files), ...indexFindings(root, designs, indexes, files));
  findings.sort(order);
  return {
    designAreas: designs.length,
    findings,
    ok: findings.length === 0,
    workItems: files.length,
  };
}
