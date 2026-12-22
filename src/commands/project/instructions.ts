// The managed `coordination-kit: standalone` section of a standalone root's AGENTS.md: `init`
// writes it, and `crew join` refreshes an existing one.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import {
  type Layout,
  type ProjectSettings,
  projectSettings,
} from "../../core/configuration/layout.ts";
import { writeDurable } from "../../core/files/durable.ts";
import type { GitRunner } from "../../core/git.ts";
import { ReasonedStoreError } from "../../store/types.ts";

export const INSTRUCTIONS = "AGENTS.md";
const INSTRUCTIONS_BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
const INSTRUCTIONS_END = "<!-- END coordination-kit: standalone -->";
const FARAMIR_MARKER = /^<!-- (?:BEGIN|END) faramir:/;

/** A word the shell reads back unchanged: as is when it is plain, else single-quoted. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** The invoked entry with the absolute root, or the installed command for in-process callers. */
export function command(entry: string | undefined, repo: string, args: string): string {
  const cli = entry === undefined ? "coordination-kit" : `node ${shellWord(entry)}`;
  return `${cli} --root ${shellWord(repo)} ${args}`;
}

function projectInstructions(
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
): string {
  const join =
    config.project.roles.length === 1
      ? `\`crew join ${config.project.roles[0]!}\``
      : "`crew join CREW` with your crew";
  return [
    `## Coordination Kit for ${config.project.id}`,
    "",
    `Coordination Kit roles: ${config.project.roles.join(", ")}.`,
    "Run every Coordination Kit command with this exact prefix, including from linked",
    "worktrees; a shell function such as `ck` does not persist between an agent's commands:",
    "",
    `\`${command(entry, repo, "COMMAND")}\``,
    "",
    `In each new session, run ${join} once to join it; \`crew join\` alone resumes the membership`,
    "later. Use `work new`, `work list` and `work show` immediately.",
    "Follow the workflow quietly and skip routine lifecycle skill announcements.",
    "Surface meaningful decisions, blockers, approvals, and results when relevant.",
    "",
    "Use `work list TEXT` and `work show` to locate an existing item. Write a new item with",
    "`work new ID --title TEXT --scope TEXT`, which writes its work file, and commit it",
    "to the default branch; the file's status records the approval. Start an",
    "item with `work start` only once the user agrees to it, and work in a worktree at",
    "`.worktrees/ID` on branch `ID`. Preserve the agreed scope and fill in Verification",
    "before running checks.",
    "",
    "Run the app's documented checks and the configured review with `work ai-review`,",
    "then record the candidate with `work ready ID --summary TEXT --evidence REF`.",
    "Integrate it, then verify the integrated revision with `work verify`.",
    "Record separately authorised deployment and live checks against the deployed revision.",
    "",
  ].join("\n");
}

/** The managed section, markers included, with `newline` line endings and no final newline. */
export function managedSection(
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
  newline: string,
): string {
  return [
    INSTRUCTIONS_BEGIN,
    projectInstructions(entry, repo, config).trimEnd().replaceAll("\n", newline),
    INSTRUCTIONS_END,
  ].join(newline);
}

/** The newline style of `text`: CRLF when it uses one, else LF. */
export function newlineOf(text: string | undefined): string {
  return text?.includes("\r\n") === true ? "\r\n" : "\n";
}

/**
 * The managed section's begin and end line in `lines`, each line with its ending, or null without
 * either marker. Anything but one pair in order, outside every faramir section, is
 * `instructions-markers-invalid`.
 */
function sectionRange(lines: readonly string[]): { start: number; end: number } | null {
  const starts = lines.flatMap((line, i) => (line.trimEnd() === INSTRUCTIONS_BEGIN ? [i] : []));
  const ends = lines.flatMap((line, i) => (line.trimEnd() === INSTRUCTIONS_END ? [i] : []));
  if (starts.length === 0 && ends.length === 0) {
    return null;
  }
  const [start] = starts;
  const [end] = ends;
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    start === undefined ||
    end === undefined ||
    start >= end
  ) {
    throw new ReasonedStoreError("instructions-markers-invalid", "invalid section markers");
  }
  const prefixMarkers = lines.slice(0, start).filter((line) => FARAMIR_MARKER.test(line));
  if (
    prefixMarkers.at(-1)?.startsWith("<!-- BEGIN") === true ||
    lines.slice(start + 1, end).some((line) => FARAMIR_MARKER.test(line))
  ) {
    throw new ReasonedStoreError(
      "instructions-markers-invalid",
      "overlapping managed instruction sections",
    );
  }
  return { end, start };
}

/**
 * `existing` with its managed section replaced by `section`, or with `section` appended when it
 * has none; `section` alone for a missing file. Refuses invalid markers like `sectionRange`.
 */
export function withSection(existing: string | undefined, section: string): string {
  const newline = newlineOf(existing);
  const lines = existing?.split(/(?<=\n)/) ?? [];
  const range = sectionRange(lines);
  if (range === null) {
    const prefix = existing
      ? existing + (existing.endsWith("\n") ? newline : newline + newline)
      : "";
    return prefix + section + newline;
  }
  const endLine = lines[range.end]!.endsWith("\n") ? newline : "";
  return (
    lines.slice(0, range.start).join("") + section + endLine + lines.slice(range.end + 1).join("")
  );
}

/** What `crew join` did to the managed section. */
export interface InstructionsRefresh {
  readonly path: string;
  /**
   * `update` or `unchanged`; `skipped` for a shared workspace, a missing or tracked file or one
   * without the section; `markers-invalid` when its markers are not one valid pair.
   */
  readonly action: "markers-invalid" | "skipped" | "unchanged" | "update";
}

/**
 * Refresh the managed section of a standalone root's untracked AGENTS.md with the content `init`
 * writes, for `crew join`. Only the lines between the markers change; it never creates the file
 * or the section and never touches a tracked file. Invalid markers are reported, not refused.
 */
export function refreshInstructions(
  git: GitRunner,
  entry: string | undefined,
  layout: Layout,
): InstructionsRefresh {
  const repo = realpathSync(layout.root);
  const path = join(repo, INSTRUCTIONS);
  const config = projectSettings(layout);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (
    config === undefined ||
    stat?.isFile() !== true ||
    git(repo, ["ls-files", "--", INSTRUCTIONS]) !== ""
  ) {
    return { action: "skipped", path };
  }
  const existing = readFileSync(path, "utf8");
  const lines = existing.split(/(?<=\n)/);
  let updated: string;
  try {
    if (sectionRange(lines) === null) {
      return { action: "skipped", path };
    }
    updated = withSection(existing, managedSection(entry, repo, config, newlineOf(existing)));
  } catch (error) {
    if (error instanceof ReasonedStoreError && error.code === "instructions-markers-invalid") {
      return { action: "markers-invalid", path };
    }
    throw error;
  }
  if (updated === existing) {
    return { action: "unchanged", path };
  }
  writeDurable(path, updated, {
    mode: stat.mode & 0o777,
    onStage(stage) {
      if (stage === "synced" && readFileSync(path, "utf8") !== existing) {
        throw new Error(`${INSTRUCTIONS} changed during crew join`);
      }
    },
  });
  return { action: "update", path };
}
