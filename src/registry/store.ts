// Read and revision-check writes to the registry and lock selected by the workspace layout.
import { lstatSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Clock } from "../core/clock.ts";
import { roleKeys } from "../core/configuration/config.ts";
import type { Layout } from "../core/configuration/layout.ts";
import {
  type DurableStage,
  JsonSyntaxError,
  readJsonIfExists,
  tempPrefix,
  writeJsonDurable,
} from "../core/files/durable.ts";
import { LockError, type LockHandle, withLock } from "../core/files/lock.ts";
import { INVALID_JSON, ValidationError } from "../core/validate.ts";
import { type Registry, type RegistryDraft, validateRegistry } from "./schema.ts";

export interface UpdateOptions {
  /** Seconds to wait for the workspace registry lock before failing with LockBusy. Default 30. */
  readonly timeoutSeconds?: number;
  /** Test hook passed to the durable write. */
  readonly onStage?: (stage: DurableStage, tempPath: string) => void;
  /**
   * The registry lock the caller already holds. The write runs under it instead of taking a second
   * descriptor, which would wait on the caller's own lock.
   */
  readonly held?: LockHandle;
}

export class RegistryMissing extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path}: registry does not exist`);
    this.name = "RegistryMissing";
    this.path = path;
  }
}

/**
 * A registry role key the configuration no longer declares, such as an app ID after the app gained
 * `roles`. Renaming the key to the role it now names, such as `APP/ROLE`, repairs the registry.
 */
export class RegistryRoleUnconfigured extends Error {
  readonly key: string;

  constructor(path: string, key: string) {
    super(
      `${path}: role key ${key} is not a configured role; rename it to the role it now names, ` +
        "such as APP/ROLE",
    );
    this.name = "RegistryRoleUnconfigured";
    this.key = key;
  }
}

/** A registry file that does not parse or validate; `issues` names each problem. */
export class RegistryInvalid extends ValidationError {
  constructor(path: string, issues: readonly string[]) {
    super(path, issues);
    this.name = "RegistryInvalid";
  }
}

export class RegistryExists extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path}: registry already exists`);
    this.name = "RegistryExists";
    this.path = path;
  }
}

export class RevisionConflict extends Error {
  readonly expected: number;
  readonly actual: number;

  constructor(expected: number, actual: number) {
    super(`registry revision is ${actual}, expected ${expected}; re-read and retry`);
    this.name = "RevisionConflict";
    this.expected = expected;
    this.actual = actual;
  }
}

const DEFAULT_TIMEOUT_SECONDS = 30;

function readValidated(layout: Layout): Registry | undefined {
  const path = layout.registryFile;
  let value: unknown;
  try {
    value = readJsonIfExists(path);
  } catch (error) {
    throw error instanceof JsonSyntaxError ? new RegistryInvalid(path, INVALID_JSON) : error;
  }
  if (value === undefined) {
    return undefined;
  }
  try {
    const keys = new Set(roleKeys(layout.config));
    const stale = Object.keys(validateRegistry(undefined, value).roles).find(
      (key) => !keys.has(key),
    );
    if (stale !== undefined) {
      throw new RegistryRoleUnconfigured(path, stale);
    }
    return validateRegistry(layout.config, value);
  } catch (error) {
    throw error instanceof ValidationError ? new RegistryInvalid(path, error.issues) : error;
  }
}

/**
 * A validated snapshot. Its `revision` is the expected revision for a later update. Throws
 * RegistryMissing without a registry file, RegistryInvalid when it does not parse or validate,
 * RegistryRoleUnconfigured for a stale role key and JsonFileError when it cannot be read.
 */
export function readRegistry(layout: Layout): Registry {
  const registry = readValidated(layout);
  if (registry === undefined) {
    throw new RegistryMissing(layout.registryFile);
  }
  return registry;
}

// Temp files from a writer that died before its rename. Removed only under the registry lock.
function removeStaleTemps(path: string): void {
  const prefix = tempPrefix(path);
  for (const name of readdirSync(dirname(path))) {
    if (name.startsWith(prefix) && name.endsWith(".tmp")) {
      unlinkSync(join(dirname(path), name));
    }
  }
}

function lockAndWrite<T>(layout: Layout, options: UpdateOptions, write: () => T): T {
  if (!lstatSync(layout.varDir, { throwIfNoEntry: false })) {
    try {
      mkdirSync(layout.varDir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
  function guardedWrite() {
    removeStaleTemps(layout.registryFile);
    return write();
  }
  if (options.held !== undefined) {
    if (options.held.path !== layout.registryLock) {
      throw new LockError(options.held.path, `is not ${layout.registryLock}`);
    }
    return guardedWrite();
  }
  return withLock(layout.registryLock, guardedWrite, {
    timeoutSeconds: options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
  });
}

/**
 * Check the revision, apply `mutate` to a private copy and set revision and updatedAt. Callers
 * hold the registry lock.
 */
function reviseRegistry(
  clock: Clock,
  layout: Layout,
  current: Registry,
  expectedRevision: number,
  mutate: (draft: RegistryDraft) => RegistryDraft | void,
): Registry {
  if (current.revision !== expectedRevision) {
    throw new RevisionConflict(expectedRevision, current.revision);
  }
  const draft = structuredClone(current) as RegistryDraft;
  const next = mutate(draft) ?? draft;
  next.revision = current.revision + 1;
  next.updatedAt = clock().toISOString();
  return validateRegistry(layout.config, next);
}

function persist(layout: Layout, options: UpdateOptions, next: Registry): Registry {
  writeJsonDurable(
    layout.registryFile,
    next,
    options.onStage === undefined ? {} : { onStage: options.onStage },
  );
  return next;
}

/**
 * Apply `mutate` to a private copy of the current registry under the workspace registry lock.
 * Rejects with RevisionConflict when the stored revision is not `expectedRevision`, and with a
 * ValidationError when the result is invalid; either way the file is unchanged. `mutate` may
 * change the draft in place or return a replacement; revision and updatedAt, from `clock`, are set
 * here.
 */
export function updateRegistry(
  clock: Clock,
  layout: Layout,
  expectedRevision: number,
  mutate: (draft: RegistryDraft) => RegistryDraft | void,
  options: UpdateOptions = {},
): Registry {
  return lockAndWrite(layout, options, () => {
    const next = reviseRegistry(clock, layout, readRegistry(layout), expectedRevision, mutate);
    return persist(layout, options, next);
  });
}

/** Write the first registry at revision 1. Rejects with RegistryExists if one is present. */
export function createRegistry(
  clock: Clock,
  layout: Layout,
  initial: Omit<Registry, "revision" | "updatedAt">,
  options: UpdateOptions = {},
): Registry {
  return lockAndWrite(layout, options, () => {
    if (readJsonIfExists(layout.registryFile) !== undefined) {
      throw new RegistryExists(layout.registryFile);
    }
    const next = validateRegistry(
      layout.config,
      structuredClone({ ...initial, revision: 1, updatedAt: clock().toISOString() }),
    );
    return persist(layout, options, next);
  });
}

/** Current names for the role keys and app IDs a registry records. */
export interface RegistryRenames {
  readonly app: (name: string) => string;
  readonly role: (name: string) => string;
}

function renamedKeys<T>(
  record: Readonly<Record<string, T>>,
  rename: (key: string) => string,
): Record<string, T> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [rename(key), value]));
}

/**
 * Apply `change` to the registry under the registry lock, once `layout.config` names the result.
 * The registry may still hold keys the configuration no longer declares, so it is read without the
 * configuration check. `expectedRevision` refuses a changed registry with RevisionConflict;
 * undefined finishes an interrupted command. Returns the registry, unchanged when `change` changes
 * nothing, or undefined when there is none.
 */
function rewriteRegistry(
  clock: Clock,
  layout: Layout,
  expectedRevision: number | undefined,
  change: (draft: RegistryDraft) => void,
  options: UpdateOptions,
): Registry | undefined {
  return lockAndWrite(layout, options, () => {
    const value = readJsonIfExists(layout.registryFile);
    if (value === undefined) {
      return undefined;
    }
    const current = validateRegistry(undefined, value);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new RevisionConflict(expectedRevision, current.revision);
    }
    const draft = structuredClone(current) as RegistryDraft;
    change(draft);
    if (isDeepStrictEqual(draft, current)) {
      return validateRegistry(layout.config, current);
    }
    const next = reviseRegistry(clock, layout, current, current.revision, () => draft);
    return persist(layout, options, next);
  });
}

/**
 * Rename registry role keys, app operations, bus owners and transfer roles under the registry lock,
 * once `layout.config` names them; see `rewriteRegistry`.
 */
export function renameRegistry(
  clock: Clock,
  layout: Layout,
  expectedRevision: number | undefined,
  renames: RegistryRenames,
  options: UpdateOptions = {},
): Registry | undefined {
  return rewriteRegistry(
    clock,
    layout,
    expectedRevision,
    (draft) => {
      draft.roles = renamedKeys(draft.roles, renames.role);
      draft.operations = renamedKeys(draft.operations, renames.app);
      for (const operation of Object.values(draft.operations)) {
        operation.busOwner = renames.role(operation.busOwner);
      }
      for (const transfer of draft.transfers) {
        transfer.roles = transfer.roles.map(renames.role);
      }
    },
    options,
  );
}

/** Whether a registry role key belongs to `app`: the app itself or `APP/ROLE`. */
export function appKey(app: string, key: string): boolean {
  return key === app || key.startsWith(`${app}/`);
}

/**
 * Remove an app's role keys and `operations` entry, and its roles from confirmed transfers, under
 * the registry lock, once `layout.config` no longer names the app; see `rewriteRegistry`. A
 * transfer left without roles is removed.
 */
export function retireRegistry(
  clock: Clock,
  layout: Layout,
  expectedRevision: number | undefined,
  app: string,
  options: UpdateOptions = {},
): Registry | undefined {
  return rewriteRegistry(
    clock,
    layout,
    expectedRevision,
    (draft) => withoutApp(draft, app),
    options,
  );
}

/** Remove the app's entries from a registry draft, as `retireRegistry` does. */
export function withoutApp(draft: RegistryDraft, app: string): RegistryDraft {
  draft.roles = Object.fromEntries(
    Object.entries(draft.roles).filter(([key]) => !appKey(app, key)),
  );
  draft.operations = Object.fromEntries(
    Object.entries(draft.operations).filter(([name]) => name !== app),
  );
  draft.transfers = draft.transfers
    .map((transfer) => ({ ...transfer, roles: transfer.roles.filter((key) => !appKey(app, key)) }))
    .filter((transfer) => transfer.roles.length > 0);
  return draft;
}

/**
 * Refuse, before anything is written, a registry that retiring `app` would leave invalid under
 * `layout.config`: RegistryRoleUnconfigured for another stale role key, else RegistryInvalid.
 */
export function checkRetirement(layout: Layout, registry: Registry, app: string): void {
  const draft = withoutApp(structuredClone(registry) as RegistryDraft, app);
  const keys = new Set(roleKeys(layout.config));
  const stale = Object.keys(draft.roles).find((key) => !keys.has(key));
  if (stale !== undefined) {
    throw new RegistryRoleUnconfigured(layout.registryFile, stale);
  }
  try {
    validateRegistry(layout.config, draft);
  } catch (error) {
    throw error instanceof ValidationError
      ? new RegistryInvalid(layout.registryFile, error.issues)
      : error;
  }
}
