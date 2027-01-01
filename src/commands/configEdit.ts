// The configuration edits of `project add`, `project rename`, `role rename`, `role add`, `role
// remove`, `project remove` and a move: each rewrites coordination-kit.json and the registry under the registry lock,
// once the file is as it was read.
import { lstatSync, mkdirSync, readFileSync } from "node:fs";

import type { Layout, LayoutPaths } from "../core/configuration/layout.ts";
import { writeDurable } from "../core/files/durable.ts";
import { holdLock, type LockHandle } from "../core/files/lock.ts";
import { StoreError } from "../store/types.ts";

/** Whether anything, a dangling link included, is at `path`. */
export const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * Run `edit` under the registry lock with the configuration as raw JSON, refusing
 * `config-conflict` when its bytes are no longer `before`.
 */
export function withUnchangedConfig<T>(
  layout: LayoutPaths,
  before: Buffer,
  edit: (raw: Record<string, unknown>, lock: LockHandle) => T,
): T {
  if (!exists(layout.varDir)) {
    mkdirSync(layout.varDir, { mode: 0o700 });
  }
  const lock = holdLock(layout.registryLock, { timeoutSeconds: 30 });
  try {
    const current = readFileSync(layout.configFile);
    if (!current.equals(before)) {
      throw new StoreError("config-conflict");
    }
    return edit(JSON.parse(current.toString("utf8")) as Record<string, unknown>, lock);
  } finally {
    lock.release();
  }
}

/** The raw configuration without `projects`. */
export function withoutProjects(
  raw: Record<string, unknown>,
  projects: readonly string[],
): Record<string, unknown> {
  const kept = Object.entries(raw.projects as object).filter(([id]) => !projects.includes(id));
  return { ...raw, projects: Object.fromEntries(kept) };
}

/** The raw configuration with `settings` set for `project`; an undefined one is removed. */
export function withSettings(
  raw: Record<string, unknown>,
  project: string,
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const projects = raw.projects as Record<string, Record<string, unknown>>;
  const entry = Object.entries({ ...projects[project], ...settings }).filter(
    ([, value]) => value !== undefined,
  );
  return { ...raw, projects: { ...projects, [project]: Object.fromEntries(entry) } };
}

/**
 * The raw configuration with each address of `launch.delivery.notify` as `current` gives it; an
 * undefined one is removed.
 */
export function withNotify(
  raw: Record<string, unknown>,
  current: (address: string) => string | undefined,
): Record<string, unknown> {
  const launch = raw.launch as { delivery?: { notify?: string[] } } | undefined;
  const addresses = launch?.delivery?.notify;
  if (addresses === undefined) {
    return raw;
  }
  const notify = [...new Set(addresses.flatMap((address) => current(address) ?? []))];
  return { ...raw, launch: { ...launch, delivery: { ...launch!.delivery, notify } } };
}

/** The longest line on which `configText` puts an array, the default width of Prettier. */
const LINE_WIDTH = 80;
const SCALAR = String.raw`(?:"(?:[^"\\]|\\.)*"|[\w.+-]+)`;
const EXPANDED_ARRAY = new RegExp(
  String.raw`^(.*)\[\n((?:\s+${SCALAR},\n)*\s+${SCALAR})\n\s*\](,?)$`,
  "gmu",
);

/**
 * The text of the configuration `value`: indented JSON, with an array of plain values on one line when it
 * fits, as Prettier writes it, so that an edit changes only its own lines of a formatted file.
 */
export function configText(value: unknown): string {
  const text = JSON.stringify(value, null, 2).replace(
    EXPANDED_ARRAY,
    (expanded, before: string, items: string, comma: string) => {
      const line = `${before}[${items.trim().replace(/,\n\s+/gu, ", ")}]${comma}`;
      return line.length > LINE_WIDTH ? expanded : line;
    },
  );
  return `${text}\n`;
}

/** Write the configuration `next`, keeping the file's mode. */
export function writeConfig(layout: Layout, next: Record<string, unknown>): void {
  writeDurable(layout.configFile, configText(next), {
    mode: lstatSync(layout.configFile).mode & 0o777,
  });
}
