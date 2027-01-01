// Work files as written by the work-file convention.
// Reads only; nothing here writes the repository.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { validDate } from "./decisions.ts";

export const WORK_DIR = join("docs", "work");
/** The convention document in docs/work/, which is not a work item. */
export const CONVENTION_FILE = "README.md";

export const STATUSES = ["proposed", "approved", "done", "cancelled", "superseded"] as const;
export const REQUIRED_FIELDS = ["id", "title", "status"] as const;
/** `approved` is accepted on existing files and never required. */
export const OPTIONAL_FIELDS = ["approved", "plan", "related", "supersedes", "role"] as const;

export type FrontMatterValue = string | readonly string[];

export interface FrontMatter {
  readonly fields: Readonly<Record<string, FrontMatterValue>>;
  /** Malformed lines, each as `line N: reason`. */
  readonly problems: readonly string[];
  /** The keys whose line is malformed: each has a problem, so none counts as missing. */
  readonly malformed: readonly string[];
}

export interface WorkFile {
  /** Repository-relative path, for example docs/work/ck-0001.md. */
  readonly path: string;
  /** The file name without .md. */
  readonly stem: string;
  readonly text: string;
  /** Null when the file does not open with a front matter block. */
  readonly frontMatter: FrontMatter | null;
}

function unquote(value: string): string {
  const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
  return quoted === null ? value : (quoted[1] ?? "");
}

function scalarOrList(value: string): FrontMatterValue | null {
  if (!value.startsWith("[")) {
    return unquote(value);
  }
  if (!value.endsWith("]")) {
    return null;
  }
  const inner = value.slice(1, -1).trim();
  return inner === "" ? [] : inner.split(",").map((item) => unquote(item.trim()));
}

/** The `---` block at the start of a file: `key: value` lines, values scalar or `[a, b]`. */
export function parseFrontMatter(text: string): FrontMatter | null {
  const lines = text.split("\n");
  if (lines[0] !== "---") {
    return null;
  }
  const end = lines.indexOf("---", 1);
  if (end < 0) {
    return { fields: {}, malformed: [], problems: ["front matter is not closed with ---"] };
  }
  const fields: Record<string, FrontMatterValue> = {};
  const problems: string[] = [];
  const malformed: string[] = [];
  for (let index = 1; index < end; index += 1) {
    const line = lines[index] ?? "";
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?: (.*))?$/.exec(line);
    if (match === null) {
      problems.push(`line ${index + 1}: expected "key: value"`);
      continue;
    }
    const [, key = "", raw = ""] = match;
    const value = scalarOrList(raw.trim());
    if (value === null) {
      problems.push(`line ${index + 1}: unterminated list for ${key}`);
      malformed.push(key);
    } else if (Object.hasOwn(fields, key)) {
      problems.push(`line ${index + 1}: ${key} is repeated`);
    } else if (key === "status" && typeof value === "string" && value !== raw.trim()) {
      // `work close` finds the released commit by the unquoted line.
      problems.push(`line ${index + 1}: status must not be quoted: write status: ${value}`);
      malformed.push(key);
    } else {
      fields[key] = value;
    }
  }
  return { fields, malformed, problems };
}

function markdownFiles(directory: string): string[] {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat === undefined) {
    return [];
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${directory} is a symbolic link`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${directory} is not a directory`);
  }
  const names = readdirSync(directory).sort();
  for (const name of names) {
    const path = join(directory, name);
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) {
      throw new Error(`${path} is a symbolic link`);
    }
    if (name.endsWith(".md") && !entry.isFile()) {
      throw new Error(`${path} is not a regular file`);
    }
    if (!entry.isFile() && !entry.isDirectory()) {
      throw new Error(`${path} is not a regular file or directory`);
    }
  }
  return names.filter((name) => name.endsWith(".md"));
}

/** Every docs/work/*.md file except the convention document, in name order. */
export function readWorkFiles(root: string): WorkFile[] {
  const directory = join(root, WORK_DIR);
  return markdownFiles(directory)
    .filter((name) => name !== CONVENTION_FILE)
    .map((name) => {
      const text = readFileSync(join(directory, name), "utf8");
      return {
        frontMatter: parseFrontMatter(text),
        path: join(WORK_DIR, name),
        stem: basename(name, ".md"),
        text,
      };
    });
}

/** The IDs a list-or-scalar field names: one ID or a list, with empty entries dropped. */
export function fieldIds(value: FrontMatterValue | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return (typeof value === "string" ? [value] : [...value]).filter((id) => id !== "");
}

/**
 * Statuses of an open item: `work take` on either begins it, and `work close` closes it as done.
 */
export const OPEN_STATUSES = ["proposed", "approved"] as const;

/** One field as a string, or undefined when it is absent or a list. */
export function field(file: WorkFile, key: string): string | undefined {
  const value = file.frontMatter?.fields[key];
  return typeof value === "string" ? value : undefined;
}

/** The value of `plan` once the user approved the plan. */
const PLAN_APPROVED = /^approved \(user, (\d{4}-\d{2}-\d{2})\)$/;

function planApproved(value: FrontMatterValue): boolean {
  const date = typeof value === "string" ? PLAN_APPROVED.exec(value)?.[1] : undefined;
  return date !== undefined && validDate(date);
}

/** Whether VALUE is one of the two forms of `plan`: `required`, or approved by the user. */
export const validPlan = (value: FrontMatterValue): boolean =>
  value === "required" || planApproved(value);

/** The start of a fenced code block, or its end. */
const FENCE = /^ {0,3}(`{3,}(?!.*`)|~{3,})/;

/**
 * Whether the Plan section has text. A comment, as `work new --plan` writes, is none. A heading in a
 * fenced code block is code.
 */
function hasPlan(text: string): boolean {
  let fence = "";
  let inSection = false;
  const uncommented = text.replaceAll(/<!--.*?-->/gsu, "");
  const lines = uncommented.split("\n").filter((line) => {
    const mark = FENCE.exec(line)?.[1];
    if (mark !== undefined && fence === "") {
      fence = mark;
    } else if (mark?.startsWith(fence) === true && line.trim() === mark) {
      fence = "";
    } else if (fence === "" && /^## /.test(line)) {
      inSection = line.trimEnd() === "## Plan";
      return false;
    }
    return inSection;
  });
  return lines.join("\n").trim() !== "";
}

/** Where the plan of an item stands: not written, written and not approved, or approved. */
export type PlanState = "missing" | "written" | "approved";

/** The state of the plan that the field `plan` of a work file asks for; null without the field. */
export function planState({
  fields: { plan },
  text,
}: {
  readonly fields: FrontMatter["fields"];
  readonly text: string;
}): PlanState | null {
  if (plan === undefined) {
    return null;
  }
  return hasPlan(text) ? (planApproved(plan) ? "approved" : "written") : "missing";
}
