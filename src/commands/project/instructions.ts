// The managed `coordination-kit: standalone` section of AGENTS.md, in a standalone root or in the
// root and each app checkout of a workspace of several apps. Only `init` writes it.
import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import { command } from "../../core/cli/command.ts";
import type { Layout, ProjectSettings } from "../../core/configuration/layout.ts";
import { workspaceOf, WorkspaceUnknown } from "../../core/configuration/workspaceLink.ts";
import { type GitRunner, repositoryRoot } from "../../core/git.ts";
import { ReasonedStoreError } from "../../store/types.ts";

export const INSTRUCTIONS = "AGENTS.md";
const INSTRUCTIONS_BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
const INSTRUCTIONS_END = "<!-- END coordination-kit: standalone -->";
const FARAMIR_MARKER = /^<!-- (?:BEGIN|END) faramir:/;

/** What one managed section names: its title, the crews that join there and the root. */
export interface SectionScope {
  readonly title: string;
  readonly crews: readonly string[];
  /** The root that the command names. */
  readonly root: string;
}

/** The scope of a standalone root's section. */
export function standaloneScope(root: string, config: ProjectSettings): SectionScope {
  return { crews: config.project.crews, root, title: config.project.id };
}

/**
 * What a session has to know before it runs the kit: the exact command, how to join and where the
 * rules are. The rules themselves come from the command, so they match the version that runs.
 */
function projectInstructions(entry: string | undefined, scope: SectionScope): string {
  const { crews } = scope;
  const joining =
    crews.length === 1
      ? `\`crew join ${crews[0]!}\``
      : `\`crew join CREW\` with your crew${crews.length === 0 ? "" : ` (${crews.join(", ")})`}`;
  return [
    `## Coordination Kit for ${scope.title}`,
    "",
    `Run \`${command(entry, scope.root, "COMMAND")}\` with this exact prefix, also from linked worktrees. ` +
      "`help` lists the commands.",
    "",
    `- In each new session, run ${joining} once. It prints the rules for working here. A session that`,
    "  restarts, resumes or compacts its context stays joined.",
    "- If you are already joined, or your context was compacted, read the rules with",
    "  `crew join --instructions`.",
    "- Never commit, stash, revert or tidy uncommitted changes you did not make.",
    "",
  ].join("\n");
}

/** The managed section, markers included, with `newline` line endings and no final newline. */
export function managedSection(
  entry: string | undefined,
  scope: SectionScope,
  newline: string,
): string {
  // Blank lines part the markers from the Markdown between them, as a Markdown formatter writes it.
  return [
    INSTRUCTIONS_BEGIN,
    "",
    projectInstructions(entry, scope).trimEnd().replaceAll("\n", newline),
    "",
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

/** A folder whose AGENTS.md holds a workspace's section, and the apps checked out there. */
interface InstructionsFolder {
  readonly folder: string;
  readonly apps: readonly string[];
  readonly scope: SectionScope;
}

/** A configured app whose checkout is missing, cannot be read or is not known to be this workspace's. */
interface UnavailableApp {
  readonly app: string;
  readonly reason:
    "app-checkout-unavailable" | "app-path-missing" | "app-root-conflict" | "workspace-unknown";
}

/** Why the workspace at `root` must leave the checkout `folder` alone, or null; `from` gives it up. */
function foreign(
  root: string,
  folder: string,
  from: string | undefined,
): UnavailableApp["reason"] | null {
  try {
    const owner = folder === root ? null : workspaceOf(folder);
    return owner === null || owner === root || owner === from ? null : "app-root-conflict";
  } catch (error) {
    if (error instanceof WorkspaceUnknown) {
      return "workspace-unknown";
    }
    throw error;
  }
}

/**
 * The folders of a workspace's sections: the root, then each other app checkout in configuration
 * order. Apps that share a checkout share its section, and an app inside the root's checkout is
 * named in the root's. `from` is the root of a workspace whose checkouts move to this one.
 */
export function workspaceFolders(
  git: GitRunner,
  layout: Pick<Layout, "config" | "root">,
  from?: string,
): { folders: InstructionsFolder[]; unavailable: UnavailableApp[] } {
  const root = realpathSync(layout.root);
  const apps = new Map<string, string[]>([[root, []]]);
  const unavailable: UnavailableApp[] = [];
  for (const id of Object.keys(layout.config.apps)) {
    const path = resolve(root, layout.config.apps[id]!.path);
    if (!existsSync(path)) {
      unavailable.push({ app: id, reason: "app-path-missing" });
      continue;
    }
    let checkout: string;
    try {
      checkout = realpathSync(repositoryRoot(git, realpathSync(path)));
    } catch {
      unavailable.push({ app: id, reason: "app-checkout-unavailable" });
      continue;
    }
    apps.set(checkout, [...(apps.get(checkout) ?? []), id]);
  }
  const folders = [...apps].flatMap(([folder, ids]) => {
    const reason = foreign(root, folder, from);
    if (reason !== null) {
      unavailable.push(...ids.map((app) => ({ app, reason })));
      return [];
    }
    const scope = {
      crews: ids.flatMap((id) => layout.config.apps[id]!.crews),
      root,
      title: ids.length === 0 ? basename(root) : ids.join(", "),
    };
    return [{ apps: ids, folder, scope }];
  });
  return { folders, unavailable };
}
