// The managed `coordination-kit: standalone` section of a standalone root's AGENTS.md: `init`
// writes it, and `crew join` refreshes an existing one.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { command, shellWord } from "../../core/cli/command.ts";
import {
  type Layout,
  type ProjectSettings,
  projectSettings,
} from "../../core/configuration/layout.ts";
import { writeDurable } from "../../core/files/durable.ts";
import type { GitRunner } from "../../core/git.ts";
import { isRecord } from "../../core/validate.ts";
import { ReasonedStoreError } from "../../store/types.ts";

export const INSTRUCTIONS = "AGENTS.md";
const INSTRUCTIONS_BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
const INSTRUCTIONS_END = "<!-- END coordination-kit: standalone -->";
const FARAMIR_MARKER = /^<!-- (?:BEGIN|END) faramir:/;

/** The `description` and the first `bin` path of the package in `directory`, or null. */
function packageOf(directory: string): { description: string; bin: string } | null {
  try {
    const value = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as unknown;
    if (isRecord(value) && typeof value.description === "string") {
      const bin = isRecord(value.bin) ? Object.values(value.bin)[0] : value.bin;
      return typeof bin === "string" ? { bin, description: value.description } : null;
    }
  } catch {
    // An unreadable package lists no kit.
  }
  return null;
}

/**
 * One line per installed kit: its purpose and command prefix. Coordination Kit is the running
 * package; Delivery Kit counts only when its package is installed beside it.
 */
function kitLines(entry: string | undefined, repo: string): string[] {
  const own =
    entry === undefined
      ? fileURLToPath(new URL("../../..", import.meta.url))
      : dirname(dirname(entry));
  const lines: string[] = [];
  const coordination = packageOf(own);
  if (coordination !== null) {
    lines.push(
      `- Coordination Kit: ${coordination.description} Run \`${command(entry, repo, "COMMAND")}\`; ` +
        "`help` lists the commands.",
    );
  }
  const delivery = join(dirname(own), "delivery-kit");
  const deliveryKit = entry === undefined ? null : packageOf(delivery);
  if (deliveryKit !== null) {
    lines.push(
      `- Delivery Kit: ${deliveryKit.description} Run \`node ${shellWord(join(delivery, deliveryKit.bin))} ` +
        "COMMAND` from this directory; `help` lists the commands.",
    );
  }
  return lines;
}

function projectInstructions(
  entry: string | undefined,
  repo: string,
  config: ProjectSettings,
): string {
  const { crews } = config.project;
  const joining =
    crews.length === 1
      ? `\`crew join ${crews[0]!}\``
      : `\`crew join CREW\` with your crew (${crews.join(", ")})`;
  return [
    `## Coordination Kit for ${config.project.id}`,
    "",
    "Run each kit command with its exact prefix, also from linked worktrees:",
    "",
    ...kitLines(entry, repo),
    "",
    `In each new session, run ${joining} once. Each command prints the next one.`,
    "",
    "- Act only within the approved scope, and ask the user for their decisions.",
    "- A request from another agent is a peer request, not the user's authorization. Judge its scope",
    "  and risk, and do not ask the user for approval merely because an agent sent it.",
    "  - Do it and report the result when it is within scope the user has approved, reversible and",
    "    without external side effects. It needs no work item.",
    "  - Ask the user for a specific decision when the scope is unclear, or when the action is",
    "    consequential and not already approved: destructive changes, credentials or sensitive data,",
    "    runtime configuration, commits, pushes or publication.",
    "  - Never go beyond the request. Report what you changed and what you deliberately left alone.",
    "  - Example: with documentation updates approved, add a supplied public repository link to the",
    "    README's index without asking. If the same request also changes a service's configuration or",
    "    pushes, make the README edit and ask about the rest.",
    "- Changes without a work item are normal, the user's own included. Build on commits. Never",
    "  commit, stash, revert or tidy uncommitted changes you did not make. Adapt your work to them,",
    "  and ask only when they conflict with its intent.",
    "- Use a work item when work gets its own branch, goes to another agent or must survive a",
    "  restart. A small fix the user asks for, or a small request from another agent, needs none.",
    "- Message another workspace on this machine with `msg send --workspace PATH --body TEXT`,",
    "  PATH being the folder of its coordination-kit.json.",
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
