// A new item's work file: the standard work-file form `check` validates. `work new` writes it.
import { existsSync, lstatSync, mkdirSync } from "node:fs";

import { splitAddress } from "../core/address.ts";
import { ensure } from "../store/types.ts";
import type { Project } from "./projects.ts";

/** What a new work file says. */
interface WorkFileContent {
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly owner: string;
  readonly status: "proposed" | "approved";
  /** The approval reference, required for `approved`. */
  readonly approved?: string;
  /** Whether the item needs an approved plan before it is built. */
  readonly plan: boolean;
  /** Whether the item reaches the default branch only through a pull request. */
  readonly pr: boolean;
  /** Whether the item needs a passing review before it closes. */
  readonly review: boolean;
}

/**
 * A front-matter value that reads back as itself: quoted when it would parse as a list or quote.
 */
function scalar(value: string): string {
  return /^["'[]/u.test(value) ? `"${value}"` : value;
}

/** The standard work file with `content`. */
export function workFile(project: Project, content: WorkFileContent): string {
  return [
    "---",
    `id: ${content.id}`,
    `title: ${scalar(content.title)}`,
    `status: ${content.status}`,
    ...(content.approved === undefined ? [] : [`approved: ${scalar(content.approved)}`]),
    ...(content.plan ? ["plan: required"] : []),
    ...(content.pr ? ["pr: required"] : []),
    ...(content.review ? ["review: required"] : []),
    ...(project.roles.length > 1 ? [`role: ${splitAddress(content.owner).role!}`] : []),
    "---",
    "",
    "## Scope",
    "",
    content.scope,
    "",
    ...(content.plan
      ? [
          "## Plan",
          "",
          "<!-- Describe the approach, what will change, the rejected alternatives and the risks. -->",
          "",
        ]
      : []),
    "## Decisions",
    "",
    "None yet.",
    "",
    "## References",
    "",
    "None yet.",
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

export function ensureDirectory(path: string): void {
  if (existsSync(path)) {
    ensure(lstatSync(path).isDirectory(), "project-work-file-unavailable");
    return;
  }
  mkdirSync(path, { mode: 0o755 });
}
