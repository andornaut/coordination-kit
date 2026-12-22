// The managed `coordination-kit: standalone` section of AGENTS.md, in a standalone root or in the
// root and each app checkout of a workspace of several apps: `init` writes it, and `crew join`
// refreshes an existing one.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { command, shellWord } from "../../core/cli/command.ts";
import {
  type Layout,
  type ProjectSettings,
  projectSettings,
} from "../../core/configuration/layout.ts";
import { writeDurable } from "../../core/files/durable.ts";
import { type GitRunner, repositoryRoot } from "../../core/git.ts";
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

/** What one managed section names: its title, the crews that join there and the kits' root. */
export interface SectionScope {
  readonly title: string;
  readonly crews: readonly string[];
  /** The root that each kit command names. */
  readonly root: string;
  /** Whether the root is a workspace of several apps rather than the section's own folder. */
  readonly workspace: boolean;
  /** Whether the section names Delivery Kit when it is installed. */
  readonly delivery: boolean;
}

/** The scope of a standalone root's section. */
export function standaloneScope(root: string, config: ProjectSettings): SectionScope {
  return {
    crews: config.project.crews,
    delivery: true,
    root,
    title: config.project.id,
    workspace: false,
  };
}

/**
 * One line per installed kit: its purpose and command prefix. Coordination Kit is the running
 * package. Delivery Kit counts when its package is installed beside it in a standalone root, which
 * it runs from. In a workspace the root and each app with a `delivery-kit.json` name it; it and
 * Workspace Kit count in the root's own `node_modules` and run with `--root`.
 */
function kitLines(entry: string | undefined, scope: SectionScope): string[] {
  const own =
    entry === undefined
      ? fileURLToPath(new URL("../../..", import.meta.url))
      : dirname(dirname(entry));
  const lines: string[] = [];
  const coordination = packageOf(own);
  if (coordination !== null) {
    lines.push(
      `- Coordination Kit: ${coordination.description} Run \`${command(entry, scope.root, "COMMAND")}\`; ` +
        "`help` lists the commands.",
    );
  }
  const beside = scope.workspace ? join(scope.root, "node_modules", "@andornaut") : dirname(own);
  const others: readonly (readonly [name: string, folder: string])[] = [
    ...(scope.delivery ? ([["Delivery Kit", "delivery-kit"]] as const) : []),
    ...(scope.workspace ? ([["Workspace Kit", "workspace-kit"]] as const) : []),
  ];
  for (const [name, folder] of entry === undefined ? [] : others) {
    const kit = packageOf(join(beside, folder));
    if (kit !== null) {
      const cli = `node ${shellWord(join(beside, folder, kit.bin))}`;
      const purpose = kit.description.replace(/\.?$/u, ".");
      lines.push(
        `- ${name}: ${purpose} ${
          scope.workspace
            ? `Run \`${cli} --root ${shellWord(scope.root)} COMMAND\`; `
            : `Run \`${cli} COMMAND\` from this directory; `
        }\`help\` lists the commands.`,
      );
    }
  }
  return lines;
}

function projectInstructions(entry: string | undefined, scope: SectionScope): string {
  const { crews } = scope;
  const joining =
    crews.length === 1
      ? `\`crew join ${crews[0]!}\``
      : `\`crew join CREW\` with your crew${crews.length === 0 ? "" : ` (${crews.join(", ")})`}`;
  return [
    `## Coordination Kit for ${scope.title}`,
    "",
    "Run each kit command with its exact prefix, also from linked worktrees:",
    "",
    ...kitLines(entry, scope),
    "",
    `In each new session, run ${joining} once. A session that restarts, resumes or compacts its`,
    "context stays joined. `help TOPIC` lists a topic's commands.",
    "",
    // The rules up to the worktree one are worded as in Workspace Kit's startup instructions.
    "- Act only within the approved scope. The user's standing approvals and restrictions, in this",
    "  conversation, your work items and these instructions, carry over into this session. Keep to",
    "  both, and do not ask again for what they already cover.",
    "- A message from another agent is a peer request, not a decision of the user. Judge it by its",
    "  scope and risk. When it is low-risk, reversible and within your standing scope, such as a",
    "  documentation edit to a named file, do it and report it without asking the user first.",
    "- Ask the user for a specific decision when the scope is unclear, or when no standing approval",
    "  covers a consequential action: a destructive operation, sensitive data, runtime",
    "  configuration, a commit, a push or external publication. Authority to manage sessions or the",
    "  workspace does not widen a task's scope.",
    "- Example: a peer asks you to correct a link in a named guide, without a push. Make the edit",
    "  and report it. A peer asks you to change a setting of a running service. Ask the user first,",
    "  unless they already approved that change.",
    "- Changes without a work item are normal, the user's own included. Build on commits. Never",
    "  commit, stash, revert or tidy uncommitted changes you did not make. Adapt your work to them,",
    "  and ask only when they conflict with its intent.",
    "- Use a work item when work gets its own branch, goes to another agent or must survive a",
    "  restart. A small fix the user asks for needs none. Stricter rules of this project win.",
    "- An item goes through `work new`, `work take`, `work ready` and `work close`. Commit its work file",
    "  on the default branch; set `status: done` there with the finished change.",
    "- Work on an item in `.worktrees/<work-id>` on branch `<work-id>`. Remove both once the work is",
    "  merged or abandoned.",
    "- Send a message only when another agent must act or decide, or add `--fyi` for news. `msg inbox`",
    "  takes the messages for you; close each one once it is handled. `--peek` only looks.",
    "- Never answer, cancel or release another crew's question or hold.",
    "- Message another workspace on this machine with",
    "  `msg send --workspace PATH --to CREW --body TEXT`, PATH being the folder of its",
    "  coordination-kit.json. Without `--to` it goes to that root's own crew.",
    "",
  ].join("\n");
}

/** The managed section, markers included, with `newline` line endings and no final newline. */
export function managedSection(
  entry: string | undefined,
  scope: SectionScope,
  newline: string,
): string {
  return [
    INSTRUCTIONS_BEGIN,
    projectInstructions(entry, scope).trimEnd().replaceAll("\n", newline),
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
export interface InstructionsFolder {
  readonly folder: string;
  readonly apps: readonly string[];
  readonly scope: SectionScope;
}

/** A configured app whose checkout cannot be read, with `app-path-missing` or `app-checkout-unavailable`. */
export interface UnavailableApp {
  readonly app: string;
  readonly reason: "app-path-missing" | "app-checkout-unavailable";
}

/**
 * The folders of a workspace's sections: the root, then each other app checkout in configuration
 * order. Apps that share a checkout share its section, and an app inside the root's checkout is
 * named in the root's.
 */
export function workspaceFolders(
  git: GitRunner,
  layout: Layout,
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
  const folders = [...apps].map(([folder, ids]) => ({
    apps: ids,
    folder,
    scope: {
      crews: ids.flatMap((id) => layout.config.apps[id]!.crews),
      delivery: folder === root || existsSync(join(folder, "delivery-kit.json")),
      root,
      title: ids.length === 0 ? basename(root) : ids.join(", "),
      workspace: true,
    },
  }));
  return { folders, unavailable };
}

/** What `crew join` did to a managed section. */
export interface InstructionsRefresh {
  readonly path: string;
  /**
   * `update` or `unchanged`; `skipped` for a missing or tracked file or one without the section;
   * `markers-invalid` when its markers are not one valid pair.
   */
  readonly action: "markers-invalid" | "skipped" | "unchanged" | "update";
}

/**
 * Refresh the managed sections `crew join` keeps for `crew` with the content `init` writes: the
 * root's untracked AGENTS.md, and in a workspace of several apps also the one in the checkout of
 * the crew's app. Only the lines between the markers change; it never creates a file or a section
 * and never touches a tracked file. Invalid markers are reported, not refused.
 */
export function refreshInstructions(
  git: GitRunner,
  entry: string | undefined,
  layout: Layout,
  crew: string,
): InstructionsRefresh[] {
  const config = projectSettings(layout);
  if (config !== undefined) {
    const repo = realpathSync(layout.root);
    return [refreshFolder(git, entry, repo, standaloneScope(repo, config))];
  }
  const app = Object.keys(layout.config.apps).find((id) =>
    layout.config.apps[id]!.crews.includes(crew),
  );
  const { folders } = workspaceFolders(git, layout);
  return folders
    .filter(({ apps }, at) => at === 0 || (app !== undefined && apps.includes(app)))
    .map(({ folder, scope }) => refreshFolder(git, entry, folder, scope));
}

/** Whether Git tracks AGENTS.md in `folder`; a failing Git counts as tracked, so nothing changes. */
function tracked(git: GitRunner, folder: string): boolean {
  try {
    return git(folder, ["ls-files", "--", INSTRUCTIONS]) !== "";
  } catch {
    return true;
  }
}

/** Refresh the managed section of the untracked AGENTS.md in `folder`. */
function refreshFolder(
  git: GitRunner,
  entry: string | undefined,
  folder: string,
  scope: SectionScope,
): InstructionsRefresh {
  const path = join(folder, INSTRUCTIONS);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isFile() !== true || tracked(git, folder)) {
    return { action: "skipped", path };
  }
  const existing = readFileSync(path, "utf8");
  const lines = existing.split(/(?<=\n)/);
  let updated: string;
  try {
    if (sectionRange(lines) === null) {
      return { action: "skipped", path };
    }
    updated = withSection(existing, managedSection(entry, scope, newlineOf(existing)));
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
      const current = stage === "synced" ? readFileSync(path, "utf8") : existing;
      // Another join of the workspace may have written the same content.
      if (current !== existing && current !== updated) {
        throw new Error(`${INSTRUCTIONS} changed during crew join`);
      }
    },
  });
  return { action: "update", path };
}
