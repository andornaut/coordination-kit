// A new item's work file: the standard work-file form `check` validates. `work new` writes it.
import { existsSync, lstatSync, mkdirSync } from "node:fs";

import { ensure } from "../store/types.ts";
import type { App } from "./apps.ts";

/** What a new work file says. */
export interface WorkFileContent {
  readonly id: string;
  readonly title: string;
  readonly scope: string;
  readonly owner: string;
  readonly status: "proposed" | "approved";
  /** The approval reference, required for `approved`. */
  readonly approved?: string;
  readonly aiReview?: string;
}

/** A front-matter value that reads back as itself: quoted when it would parse as a list or quote. */
function scalar(value: string): string {
  return /^["'[]/u.test(value) ? `"${value}"` : value;
}

/** The standard work file with `content`. */
export function workFile(app: App, content: WorkFileContent): string {
  return [
    "---",
    `id: ${content.id}`,
    `title: ${scalar(content.title)}`,
    `status: ${content.status}`,
    ...(content.approved === undefined ? [] : [`approved: ${scalar(content.approved)}`]),
    ...(app.roles.length > 1 ? [`owner: ${content.owner}`] : []),
    ...(content.aiReview === undefined ? [] : [`ai-review: ${content.aiReview}`]),
    "---",
    "",
    "## Scope",
    "",
    content.scope,
    "",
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
    ensure(lstatSync(path).isDirectory(), "app-work-file-unavailable");
    return;
  }
  mkdirSync(path, { mode: 0o755 });
}
