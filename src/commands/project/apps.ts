// The apps that `init PATH...` adds to a workspace: their IDs, short names and crews.
import { existsSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import {
  type AppEntry,
  MAX_SHORT_LENGTH,
  type WorkspaceConfig,
} from "../../core/configuration/config.ts";
import { CONFIG_FILE_NAME } from "../../core/configuration/layout.ts";
import type { Json } from "../../core/validate.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { text, type Values } from "../args.ts";
import { MAIN } from "../crewAdd.ts";

const MAX_ID_LENGTH = 64;

/** What `init` does with the app of one PATH. */
export interface AppChange {
  readonly action: "added" | "crews-added" | "unchanged";
  readonly app: string;
  readonly path: string;
}

/**
 * A short name for `id` that is not in `taken`. It leaves out the first words that `id` shares with
 * one of the other app `ids`, which would not tell the apps apart.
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

/** The app ID that the name of `directory` gives. */
const directoryId = (directory: string): string =>
  basename(directory)
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, MAX_ID_LENGTH);

/** The options whose value differs from the existing app `id`, each with what changes it. */
export function optionConflicts(id: string, app: AppEntry, values: Values): string[] {
  const crews = values.crew as string[] | undefined;
  const differs = {
    app: values.app !== id,
    crew: crews?.map((crew) => `${id}/${crew}`).join() !== app.crews.join(),
    name: values.name !== app.name,
    short: values.short !== app.short,
  };
  const change = {
    app: `--app differs from app ${id} of ${CONFIG_FILE_NAME}: omit it, or run app rename ${id} NEW`,
    crew: `--crew differs from the crews of ${id} in ${CONFIG_FILE_NAME}: omit it`,
    name: `--name differs from the name of ${id} in ${CONFIG_FILE_NAME}: omit it`,
    short: `--short differs from the short name of ${id} in ${CONFIG_FILE_NAME}: omit it`,
  };
  return (["app", "crew", "name", "short"] as const)
    .filter((option) => values[option] !== undefined && differs[option])
    .map((option) => change[option]);
}

const SLUG_FORM = "lowercase letters, digits, dashes and underscores";

/**
 * A configuration issue of the app `init` proposes, worded as a problem with the option that
 * supplies the value: the configuration file it would go into does not exist yet.
 */
export function optionProblem(issue: string, app: string, values: Values): string {
  const at = `/apps/${app}`;
  const separator = issue.startsWith(at) ? issue.indexOf(": ", at.length) : -1;
  if (separator === -1) {
    return issue;
  }
  const field = issue.slice(at.length, separator);
  const message = issue.slice(separator + 2);
  const quoted = JSON.stringify(app);
  if (field === "") {
    return values.app === undefined
      ? `--app ID: the app ID defaults to the checkout directory's name, and ${message}; pass an ID of ${SLUG_FORM}`
      : `--app ID: ${message}; use ${SLUG_FORM}`;
  }
  if (field === "/short") {
    return `--short SHORT: ${message}; pass a short name of ${SLUG_FORM} for app ${quoted}`;
  }
  if (field === "/name") {
    return `--name NAME: ${message}; pass a display name for app ${quoted}`;
  }
  if (/^\/(crews|defaultCrew)(\/|$)/.test(field)) {
    return `--crew CREW: ${message}; a crew name is ${SLUG_FORM}`;
  }
  return issue;
}

interface AppsPlan {
  /** The apps to write. */
  readonly apps: Record<string, Json>;
  /** The apps with the crews of `crewsToAdd` as well, for validation. */
  readonly complete: Record<string, Json>;
  readonly changes: readonly AppChange[];
  /** The crews, as `APP/CREW`, that `crew add` gives an existing app, moving its records. */
  readonly crewsToAdd: readonly string[];
}

/**
 * The apps of the raw configuration `raw`, which reads as `config`, with one for each of
 * `directories`. The options `values` are those of the only directory.
 */
export function planApps(
  root: string,
  { config, raw }: { config: WorkspaceConfig | undefined; raw: Json },
  directories: readonly string[],
  values: Values,
): AppsPlan {
  const apps = { ...(raw.apps as Record<string, Json>) };
  const complete = { ...apps };
  const crews = (values.crew as string[] | undefined) ?? [];
  const crewsToAdd: string[] = [];
  /** Without a setting, the instructions of an app's crews go into its own checkout. */
  const instructionsRoot = (directory: string, app?: AppEntry) =>
    directory === root || (app?.instructionsRoot ?? raw.instructionsRoot) !== undefined
      ? {}
      : { instructionsRoot: join(relative(root, directory), "docs/crews") };

  const existing = (directory: string, id: string, app: AppEntry): AppChange => {
    const conflicts = optionConflicts(id, app, { ...values, crew: undefined });
    if (conflicts.length > 0) {
      throw new ReasonedStoreError("init-config-conflict", conflicts.join("; "));
    }
    const declared = apps[id]!.crews as string[] | undefined;
    // `crew add` calls an app's only crew main once the app gets another one.
    const known = declared ?? [MAIN];
    const missing = crews.filter((crew) => !known.includes(crew));
    if (missing.length === 0) {
      return { action: "unchanged", app: id, path: directory };
    }
    crewsToAdd.push(...missing.map((crew) => `${id}/${crew}`));
    apps[id] = { ...apps[id], ...instructionsRoot(directory, app) };
    complete[id] = { defaultCrew: MAIN, ...apps[id], crews: [...known, ...missing] };
    return { action: "crews-added", app: id, path: directory };
  };

  const added = (directory: string): AppChange => {
    const id = text(values, "app") ?? directoryId(directory);
    const taken = new Set(
      Object.entries(apps).flatMap(([other, { short }]) => [other, String(short ?? other)]),
    );
    if (id === "" || taken.has(id)) {
      const reason = id === "" ? "its name gives no app ID" : `app ID ${id} is taken`;
      throw new ReasonedStoreError(
        "app-id-unavailable",
        `${directory}: ${reason}; run init for it alone with --app ID`,
      );
    }
    const ids = [...Object.keys(apps), ...directories.map(directoryId)];
    const short =
      text(values, "short") ??
      shortName(
        id,
        taken,
        ids.filter((other) => other !== id),
      );
    apps[id] = {
      ...(values.name === undefined ? {} : { name: values.name }),
      ...(short === id ? {} : { short }),
      path: relative(root, directory) || ".",
      ...(crews.length === 0
        ? {}
        : { crews, defaultCrew: crews[0], ...instructionsRoot(directory) }),
    };
    complete[id] = apps[id];
    return { action: "added", app: id, path: directory };
  };

  const changes = directories.map((directory) => {
    const found = Object.entries(config?.apps ?? {}).find(([, app]) => {
      const path = resolve(root, app.path);
      return existsSync(path) && realpathSync(path) === directory;
    });
    return found === undefined ? added(directory) : existing(directory, ...found);
  });
  return { apps, changes, complete, crewsToAdd };
}
