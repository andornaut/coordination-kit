// `check` validates one project's docs/work front matter and topic summaries.
// Findings name the file, line and rule without echoing matched private text.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { slugProblem, splitAddress } from "../core/address.ts";
import type { SummaryLimits } from "../core/configuration/layout.ts";
import { WORK_ID } from "../core/ids.ts";
import { type PrivateText, privateText } from "../core/privateText.ts";
import { parseDecisions } from "./decisions.ts";
import {
  CONVENTION_FILE,
  field,
  fieldIds,
  type FrontMatterValue,
  OPTIONAL_FIELDS,
  planState,
  readWorkFiles,
  REQUIRED_FIELDS,
  STATUSES,
  validPlan,
  WORK_DIR,
  type WorkFile,
} from "./files.ts";
import { type OwnerProject, roleAddress } from "./owner.ts";
import {
  coveredIds,
  SUMMARY_DIR,
  SUMMARY_INDEX,
  summaryFiles,
  type SummaryFindingCode,
  summaryFindings,
} from "./summaries.ts";

export type FindingCode =
  | SummaryFindingCode
  | "decision-invalid"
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
  | "session-uuid"
  | "status-invalid"
  | "supersedes-missing"
  | "work-files-missing";

export interface Finding {
  readonly path: string;
  readonly line?: number;
  readonly code: FindingCode;
  readonly message: string;
}

interface WorkCheck {
  readonly ok: boolean;
  readonly workItems: number;
  readonly findings: readonly Finding[];
}

const PRIVATE_TEXT_MESSAGES: Readonly<Record<PrivateText, string>> = {
  "home-path": "contains a home-directory absolute path",
  "host-name": "contains this machine's host name",
  "session-uuid": "contains a UUID, such as a message or session ID",
};
const KNOWN_FIELDS: ReadonlySet<string> = new Set([...REQUIRED_FIELDS, ...OPTIONAL_FIELDS]);

/**
 * Why a work file's `role` is invalid, or null: it is a role's name, of the project when that is
 * known.
 */
function ownerProblem(owner: FrontMatterValue, project: OwnerProject | undefined): string | null {
  if (typeof owner !== "string" || slugProblem(owner) !== null) {
    return "role must be the name of a role, without its project";
  }
  if (project !== undefined && roleAddress(project, owner) === null) {
    const names = project.roles.flatMap((address) => splitAddress(address).role ?? []);
    return names.length === 0
      ? `${project.id} has one role: remove the role field`
      : `role must be a role of ${project.id}: ${names.join(", ")}`;
  }
  return null;
}

function frontMatterFindings(file: WorkFile, project: OwnerProject | undefined): Finding[] {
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
      // A key on a malformed line already has its problem.
      if (!file.frontMatter.malformed.includes(key)) {
        findings.push({ code: "field-missing", message: `${key} is required`, path });
      }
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
  const { plan } = fields;
  if (plan !== undefined && !validPlan(plan)) {
    const message = "plan must be required or approved (user, YYYY-MM-DD)";
    findings.push({ code: "field-invalid", message, path });
  } else if (
    plan !== undefined &&
    plan !== "required" &&
    planState({ fields, text: file.text }) === "missing"
  ) {
    const message = "plan is approved, but the Plan section is empty";
    findings.push({ code: "field-invalid", message, path });
  }
  for (const key of ["pr", "review"]) {
    if (fields[key] !== undefined && fields[key] !== "required") {
      findings.push({ code: "field-invalid", message: `${key} must be required`, path });
    }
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
  const owner = fields.role === undefined ? null : ownerProblem(fields.role, project);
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
 * shares an item: front matter, required and known fields, `role`, `id` and `status`.
 */
export function workFileFieldFindings(file: WorkFile, project: OwnerProject): Finding[] {
  return frontMatterFindings(file, project).filter(
    (finding) => finding.code !== "decision-invalid",
  );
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
 * and private text. Cross-file rules need the whole checkout.
 */
function workFileFindings(hostname: string, file: WorkFile, project?: OwnerProject): Finding[] {
  return [
    ...frontMatterFindings(file, project),
    ...privacyFindings(hostname, file.path, file.text),
  ];
}

function idFindings(files: readonly WorkFile[], covered: ReadonlySet<string>): Finding[] {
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
      if (!byId.has(target) && !covered.has(target)) {
        findings.push({
          code: "supersedes-missing",
          message: `supersedes ${target}, which is not a work item`,
          path: file.path,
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

/** The findings `check` reports for the topic summaries under `root`. */
export function checkSummaries(hostname: string, limits: SummaryLimits, root: string): Finding[] {
  return [
    ...summaryFindings(limits, root),
    ...[SUMMARY_INDEX, ...summaryFiles(root)]
      .map((name) => join(SUMMARY_DIR, name))
      .filter((path) => existsSync(join(root, path)))
      .flatMap((path) => privacyFindings(hostname, path, readFileSync(join(root, path), "utf8"))),
  ].sort(order);
}

/**
 * Check the work files and convention document under `root`. With `project`, each `role` must also
 * name one of its roles. `hostname`, this machine's host name, is private text like a
 * home-directory path or a UUID.
 */
export function checkWork(hostname: string, root: string, project?: OwnerProject): WorkCheck {
  const findings: Finding[] = [];
  const covered = coveredIds(root) ?? new Set();
  // Git keeps no empty directory, so a clone lacks it once every work file is summarized.
  if (covered.size === 0 && !existsSync(join(root, WORK_DIR))) {
    findings.push({ code: "work-files-missing", message: "does not exist", path: WORK_DIR });
  }
  const files = readWorkFiles(root);
  for (const file of files) {
    findings.push(...workFileFindings(hostname, file, project));
  }
  const convention = join(WORK_DIR, CONVENTION_FILE);
  if (existsSync(join(root, convention))) {
    const text = readFileSync(join(root, convention), "utf8");
    findings.push(...privacyFindings(hostname, convention, text));
  }
  findings.push(...idFindings(files, covered));
  findings.sort(order);
  return {
    findings,
    ok: findings.length === 0,
    workItems: files.length,
  };
}
