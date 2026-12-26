// The managed `coordination-kit: standalone` section of AGENTS.md, in a single-project root or in the
// root and each project checkout of a workspace of several projects. `init` writes it, and
// so does each command that changes the projects or roles of a workspace.
import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import { command } from "../../core/cli/command.ts";
import type { Layout, SingleProjectSettings } from "../../core/configuration/layout.ts";
import { workspaceOf, WorkspaceUnknown } from "../../core/configuration/workspaceLink.ts";
import { type GitRunner, repositoryRoot } from "../../core/git.ts";
import { ReasonedStoreError } from "../../store/types.ts";

export const INSTRUCTIONS = "AGENTS.md";
const INSTRUCTIONS_BEGIN = "<!-- BEGIN coordination-kit: standalone -->";
const INSTRUCTIONS_END = "<!-- END coordination-kit: standalone -->";
const FARAMIR_MARKER = /^<!-- (?:BEGIN|END) faramir:/;

/** What one managed section names: its title, the roles that join there and the root. */
export interface SectionScope {
  readonly title: string;
  readonly roles: readonly string[];
  /** The root that the command names. */
  readonly root: string;
}

/** The scope of a single-project root's section. */
export function singleProjectScope(root: string, config: SingleProjectSettings): SectionScope {
  return { roles: config.project.roles, root, title: config.project.id };
}

/**
 * What a session has to know before it runs the kit: the exact command, how to join and where the
 * rules are. The rules themselves come from the command, so they match the version that runs.
 */
function projectInstructions(entry: string | undefined, scope: SectionScope): string {
  const { roles } = scope;
  const joining =
    roles.length === 1
      ? `\`session join ${roles[0]!}\``
      : `\`session join ADDRESS\` with your role${roles.length === 0 ? "" : ` (${roles.join(", ")})`}`;
  return [
    `## Coordination Kit for ${scope.title}`,
    "",
    `Run \`${command(entry, scope.root, "COMMAND")}\` with this exact prefix, also from linked worktrees. ` +
      "`help` lists the commands.",
    "",
    `- In each new session, run ${joining} once. It prints the rules for working here. A session that`,
    "  restarts, resumes or compacts its context stays joined.",
    "- If you are already joined, or your context was compacted, read the rules with",
    "  `session join --instructions`.",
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

/** A folder whose AGENTS.md holds a workspace's section, and the projects checked out there. */
interface InstructionsFolder {
  readonly folder: string;
  readonly projects: readonly string[];
  readonly scope: SectionScope;
}

/**
 * A configured project whose checkout is missing, cannot be read or is not known to be this
 * workspace's.
 */
interface UnavailableProject {
  readonly project: string;
  readonly reason:
    | "project-checkout-unavailable"
    | "project-path-missing"
    | "project-root-conflict"
    | "workspace-unknown";
}

/**
 * Why the workspace at `root` must leave the checkout `folder` alone, or null; `from` gives it up.
 */
function foreign(
  root: string,
  folder: string,
  from: string | undefined,
): UnavailableProject["reason"] | null {
  try {
    const owner = folder === root ? null : workspaceOf(folder);
    return owner === null || owner === root || owner === from ? null : "project-root-conflict";
  } catch (error) {
    if (error instanceof WorkspaceUnknown) {
      return "workspace-unknown";
    }
    throw error;
  }
}

/**
 * The folders of a workspace's sections: the root, then each other project checkout in
 * configuration order. Projects that share a checkout share its section, and a project inside the
 * root's checkout is named in the root's. `from` is the root of a workspace whose checkouts move to
 * this one.
 */
export function workspaceFolders(
  git: GitRunner,
  layout: Pick<Layout, "config" | "root">,
  from?: string,
): { folders: InstructionsFolder[]; unavailable: UnavailableProject[] } {
  const root = realpathSync(layout.root);
  const projects = new Map<string, string[]>([[root, []]]);
  const unavailable: UnavailableProject[] = [];
  for (const id of Object.keys(layout.config.projects)) {
    const path = resolve(root, layout.config.projects[id]!.path);
    if (!existsSync(path)) {
      unavailable.push({ project: id, reason: "project-path-missing" });
      continue;
    }
    let checkout: string;
    try {
      checkout = realpathSync(repositoryRoot(git, realpathSync(path)));
    } catch {
      unavailable.push({ project: id, reason: "project-checkout-unavailable" });
      continue;
    }
    projects.set(checkout, [...(projects.get(checkout) ?? []), id]);
  }
  const folders = [...projects].flatMap(([folder, ids]) => {
    const reason = foreign(root, folder, from);
    if (reason !== null) {
      unavailable.push(...ids.map((project) => ({ project, reason })));
      return [];
    }
    const scope = {
      roles: ids.flatMap((id) => layout.config.projects[id]!.roles),
      root,
      title: ids.length === 0 ? basename(root) : ids.join(", "),
    };
    return [{ folder, projects: ids, scope }];
  });
  return { folders, unavailable };
}
