// The apps that `init` and `app add` configure: their IDs, short names and crews.
import { existsSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

import {
  type AppEntry,
  MAX_SHORT_LENGTH,
  type WorkspaceConfig,
} from "../../core/configuration/config.ts";
import { CONFIG_FILE_NAME } from "../../core/configuration/layout.ts";
import { workspaceOf } from "../../core/configuration/workspaceLink.ts";
import type { Json } from "../../core/validate.ts";
import { ReasonedStoreError } from "../../store/types.ts";
import { text, type Values } from "../args.ts";

const MAX_ID_LENGTH = 64;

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
export const directoryId = (directory: string): string =>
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

/**
 * The `instructionsRoot` that puts the crew instructions of an app at `path` into its own checkout. An app
 * at the root needs none, and a setting stays.
 */
export function checkoutInstructionsRoot(
  root: string,
  config: { readonly instructionsRoot?: unknown },
  app: { readonly instructionsRoot?: string; readonly path: string },
): { readonly instructionsRoot?: string } {
  return resolve(root, app.path) === resolve(root) ||
    (app.instructionsRoot ?? config.instructionsRoot) !== undefined
    ? {}
    : { instructionsRoot: join(app.path, "docs/crews") };
}

const SLUG_FORM = "lowercase letters, digits, dashes and underscores";

/**
 * A configuration issue of an app that is not configured yet, worded as a problem with the option that
 * supplies the value.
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
      ? `--app ID: the app ID comes from the checkout directory's name, and ${message}; pass an ID of ${SLUG_FORM}`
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

/** An app of `app add`, and the real path of its checkout. */
export interface AddedApp {
  readonly app: string;
  /** The workspace had the app already. */
  readonly duplicate: boolean;
  readonly path: string;
}

/**
 * The apps of the raw configuration `raw`, which reads as `config`, with one for each of the checkouts
 * `directories` that has no app yet. The options `values` are those of the only one.
 */
export function planApps(
  root: string,
  { config, raw }: { config: WorkspaceConfig; raw: Json },
  directories: readonly string[],
  values: Values,
): { readonly apps: Record<string, Json>; readonly results: readonly AddedApp[] } {
  const apps = { ...(raw.apps as Record<string, Json>) };
  const crews = values.crew as string[] | undefined;
  const results = directories.map((directory): AddedApp => {
    const owner = workspaceOf(directory);
    if (owner !== null && owner !== root) {
      throw new ReasonedStoreError(
        "app-root-conflict",
        `${directory} is in the workspace ${owner}: add --move to bring it over`,
      );
    }
    const found = Object.entries(config.apps).find(([, { path }]) => {
      const at = resolve(root, path);
      return existsSync(at) && realpathSync(at) === directory;
    });
    if (found !== undefined) {
      const conflicts = optionConflicts(...found, values);
      if (conflicts.length > 0) {
        throw new ReasonedStoreError("init-config-conflict", conflicts.join("; "));
      }
      return { app: found[0], duplicate: true, path: directory };
    }
    const id = text(values, "app") ?? directoryId(directory);
    const taken = new Set(
      Object.entries(apps).flatMap(([other, { short }]) => [other, String(short ?? other)]),
    );
    if (id === "" || taken.has(id)) {
      const reason = id === "" ? "its name gives no app ID" : `app ID ${id} is taken`;
      throw new ReasonedStoreError(
        "app-id-unavailable",
        `${directory}: ${reason}; add it alone with --app ID`,
      );
    }
    const ids = [...Object.keys(apps), ...directories.map(directoryId)];
    const others = ids.filter((other) => other !== id);
    const short = text(values, "short") ?? shortName(id, taken, others);
    const path = relative(root, directory) || ".";
    apps[id] = {
      ...(values.name === undefined ? {} : { name: values.name }),
      ...(short === id ? {} : { short }),
      path,
      ...(crews === undefined ? {} : { crews, defaultCrew: crews[0] }),
      ...(crews === undefined ? {} : checkoutInstructionsRoot(root, raw, { path })),
    };
    return { app: id, duplicate: false, path: directory };
  });
  return { apps, results };
}
