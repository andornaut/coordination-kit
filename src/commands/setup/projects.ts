// The projects that `init` and `project add` configure: their IDs, short names and roles.
import { basename, join, relative, resolve } from "node:path";

import {
  CONFIG_FILE_NAME,
  MAX_SHORT_LENGTH,
  type ProjectEntry,
  type WorkspaceConfig,
} from "../../core/configuration/layout.ts";
import { workspaceOf, WorkspaceUnknown } from "../../core/configuration/workspaceLink.ts";
import { realpathIfExists } from "../../core/files/durable.ts";
import { MAX_ID } from "../../core/limits.ts";
import type { Json } from "../../core/validate.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { text, type Values } from "../args.ts";

/**
 * A short name for `id` that is not in `taken`. It leaves out the first words that `id` shares with
 * one of the other project `ids`, which would not tell the projects apart.
 */
export function shortName(id: string, taken: ReadonlySet<string>, ids: readonly string[]): string {
  if (id.length <= MAX_SHORT_LENGTH) {
    return id;
  }
  const words = id.split(/[-_]+/);
  const shared = ids.map((other) => {
    const found = other.split(/[-_]+/);
    return Math.max(
      0,
      words.findIndex((word, index) => word !== found[index]),
    );
  });
  const base = words.slice(Math.max(0, ...shared)).join("-");
  const cut = (length: number) => {
    const start = base.slice(0, length);
    // Whole words, unless the first one alone is too long.
    const end = base.length > length && base[length] !== "-" ? start.lastIndexOf("-") : -1;
    return (end > 0 ? start.slice(0, end) : start).replace(/-+$/, "");
  };
  let short = cut(MAX_SHORT_LENGTH);
  for (let number = 2; taken.has(short); number++) {
    short = `${cut(MAX_SHORT_LENGTH - String(number).length)}${number}`;
  }
  return short;
}

/**
 * The short name in the raw configuration of a project of `projects` that is renamed `from` `to`: made anew
 * when it is the one that `from` gives, beside the other projects or alone as in `init`, else as it is.
 * Undefined when it is the ID.
 */
export function renamedShort(
  projects: Readonly<Record<string, { readonly short?: string }>>,
  from: string,
  to: string,
): string | undefined {
  const others = Object.entries(projects).filter(([id]) => id !== from);
  const ids = others.map(([id]) => id);
  const taken = new Set(others.flatMap(([id, { short }]) => [id, short ?? id]));
  const { short } = projects[from]!;
  const generated = [shortName(from, taken, ids), shortName(from, new Set(), [])];
  if (!generated.includes(short ?? from)) {
    return short;
  }
  const next = shortName(to, taken, ids);
  return next === to ? undefined : next;
}

/** The project ID that the name of `directory` gives. */
export const directoryId = (directory: string): string =>
  basename(directory)
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, MAX_ID);

/** The options whose value differs from the existing project `id`, each with what changes it. */
export function optionConflicts(id: string, project: ProjectEntry, values: Values): string[] {
  const roles = values.role as string[] | undefined;
  const differs = {
    name: values.name !== project.name,
    project: values.project !== id,
    role: roles?.map((role) => `${id}/${role}`).join() !== project.roles.join(),
    short: values.short !== project.short,
  };
  const change = {
    name: `--name differs from the configured name in ${CONFIG_FILE_NAME}: omit it`,
    project:
      `--project differs from the configured project ID in ${CONFIG_FILE_NAME}: omit it, ` +
      "or run project rename PROJECT NEW",
    role: `--role differs from the configured roles in ${CONFIG_FILE_NAME}: omit it`,
    short: `--short differs from the configured short name in ${CONFIG_FILE_NAME}: omit it`,
  };
  return (["project", "role", "name", "short"] as const)
    .filter((option) => values[option] !== undefined && differs[option])
    .map((option) => change[option]);
}

/**
 * The `instructionsRoot` that puts the role instructions of a project at `path` into its own
 * checkout. A project at the root needs none, and a setting stays.
 */
export function checkoutInstructionsRoot(
  root: string,
  config: { readonly instructionsRoot?: unknown },
  project: { readonly instructionsRoot?: string; readonly path: string },
): { readonly instructionsRoot?: string } {
  return resolve(root, project.path) === resolve(root) ||
    (project.instructionsRoot ?? config.instructionsRoot) !== undefined
    ? {}
    : { instructionsRoot: join(project.path, "docs/roles") };
}

/**
 * A configuration issue of a project that is not configured yet, worded as a problem with the
 * option that supplies the value. Its cause and accepted form contain no supplied value.
 */
export function optionProblem(issue: string, project: string, values: Values): string {
  const at = `/projects/${project}`;
  const separator = issue.startsWith(at) ? issue.indexOf(": ", at.length) : -1;
  if (separator === -1) {
    return issue;
  }
  const field = issue.slice(at.length, separator);
  const message = issue.slice(separator + 2);
  if (field === "") {
    return values.project === undefined
      ? `--project ID: the ID comes from the checkout directory's name; ${message}`
      : `--project ID: ${message}`;
  }
  if (field === "/short") {
    return `--short SHORT: ${message}`;
  }
  if (field === "/name") {
    return `--name NAME: ${message}`;
  }
  if (/^\/(roles|defaultRole)(\/|$)/.test(field)) {
    return `--role ROLE: ${message}`;
  }
  return issue;
}

/** A project of `project add`, and the real path of its checkout. */
export interface AddedProject {
  readonly project: string;
  /** The workspace had the project already. */
  readonly duplicate: boolean;
  readonly path: string;
}

/** The real path of a configured project, or null only for a confirmed absence. */
function configuredRealpath(root: string, path: string): string | null {
  const at = resolve(root, path);
  try {
    return realpathIfExists(at);
  } catch (error) {
    throw new WorkspaceUnknown(
      "the project checkout cannot be resolved; repair access or restore it, then retry",
      error,
    );
  }
}

/**
 * The projects of the raw configuration `raw`, which reads as `config`, with one for each of the
 * checkouts `directories` that has no project yet. The options `values` are those of the only one.
 */
export function planProjects(
  root: string,
  { config, raw }: { config: WorkspaceConfig; raw: Json },
  directories: readonly string[],
  values: Values,
): { readonly projects: Record<string, Json>; readonly results: readonly AddedProject[] } {
  const projects = { ...(raw.projects as Record<string, Json>) };
  const roles = values.role as string[] | undefined;
  const results = directories.map((directory): AddedProject => {
    const owner = workspaceOf(directory);
    if (owner !== null && owner !== root) {
      throw new ReasonedStoreError(
        "project-root-conflict",
        "the checkout belongs to another workspace: add --move to bring it over",
      );
    }
    const found = Object.entries(config.projects).find(
      ([, { path }]) => configuredRealpath(root, path) === directory,
    );
    if (found !== undefined) {
      const conflicts = optionConflicts(...found, values);
      if (conflicts.length > 0) {
        throw new ReasonedStoreError("init-config-conflict", conflicts.join("; "));
      }
      return { duplicate: true, path: directory, project: found[0] };
    }
    const id = text(values, "project") ?? directoryId(directory);
    const taken = new Set(
      Object.entries(projects).flatMap(([other, { short }]) => [other, String(short ?? other)]),
    );
    if (id === "" || taken.has(id)) {
      const reason =
        id === "" ? "the checkout name gives no project ID" : "the project ID is already taken";
      throw new ReasonedStoreError(
        "project-id-unavailable",
        `${reason}; add the project alone with --project ID and an unused ID`,
      );
    }
    const ids = [...Object.keys(projects), ...directories.map(directoryId)];
    const others = ids.filter((other) => other !== id);
    const short = text(values, "short") ?? shortName(id, taken, others);
    const path = relative(root, directory) || ".";
    projects[id] = {
      ...(values.name === undefined ? {} : { name: values.name }),
      ...(short === id ? {} : { short }),
      path,
      ...(roles === undefined ? {} : { defaultRole: roles[0], roles }),
      ...(roles === undefined ? {} : checkoutInstructionsRoot(root, raw, { path })),
    };
    return { duplicate: false, path: directory, project: id };
  });
  return { projects, results };
}
