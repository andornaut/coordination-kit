// Read and revision-check writes to the registry and lock selected by the workspace layout.
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { roleOf } from "../core/address.ts";
import { outdatedCommand } from "../core/cli/installed.ts";
import type { Clock } from "../core/clock.ts";
import { type Layout, roleAddresses } from "../core/configuration/layout.ts";
import {
  type DurableStage,
  JsonFileError,
  JsonSyntaxError,
  lstatIfExists,
  readJsonIfExists,
  tempPrefix,
  writeJsonDurable,
} from "../core/files/durable.ts";
import { LockError, type LockHandle, withLock } from "../core/files/lock.ts";
import { INVALID_JSON, ValidationError } from "../core/validate.ts";
import { type Registry, type RegistryDraft, validateRegistry } from "./schema.ts";
import { sessionsAt } from "./sessions.ts";

interface UpdateOptions {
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

/** A session of a role the configuration no longer declares. */
export class RegistryRoleUnconfigured extends Error {
  readonly key: string;

  constructor(path: string, key: string) {
    super(`${path}: role ${key} is not a configured role`);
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

/** The registry of a root without a registry file: no sessions, at revision 0. */
const EMPTY_REGISTRY: Registry = {
  revision: 0,
  schema: 3,
  sessions: [],
  updatedAt: "1970-01-01T00:00:00Z",
};

/** The stored JSON, or undefined only when the path's absence is confirmed. */
function readRegistryValue(layout: Pick<Layout, "registryFile">): unknown {
  const path = layout.registryFile;
  const value = readJsonIfExists(path);
  if (value !== undefined) {
    return value;
  }
  try {
    if (lstatIfExists(path) === null) {
      return undefined;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new JsonFileError(path, `cannot read (${code ?? "error"})`, code);
  }
  throw new JsonFileError(path, "cannot read (ENOENT)", "ENOENT");
}

/**
 * `value` as a registry under `layout.config`: RegistryRoleUnconfigured for a session of a role the
 * configuration does not declare, RegistryInvalid for any other problem.
 */
function validateConfigured(layout: Layout, value: unknown): Registry {
  try {
    const registry = validateRegistry(undefined, value);
    const keys = new Set(roleAddresses(layout.config));
    const stale = registry.sessions.find(({ address }) => !keys.has(roleOf(address)));
    if (stale !== undefined) {
      throw new RegistryRoleUnconfigured(layout.registryFile, stale.address);
    }
    return registry;
  } catch (error) {
    throw error instanceof ValidationError
      ? new RegistryInvalid(layout.registryFile, [...error.issues, ...outdatedCommand(layout.root)])
      : error;
  }
}

/**
 * A validated snapshot, EMPTY_REGISTRY without a registry file. Its `revision` is the expected
 * revision for a later update. Throws RegistryInvalid when it does not parse or validate,
 * RegistryRoleUnconfigured for a session of an unconfigured role and JsonFileError when it cannot
 * be read.
 */
export function readRegistry(layout: Layout): Registry {
  let value: unknown;
  try {
    value = readRegistryValue(layout);
  } catch (error) {
    throw error instanceof JsonSyntaxError
      ? new RegistryInvalid(layout.registryFile, INVALID_JSON)
      : error;
  }
  return value === undefined ? EMPTY_REGISTRY : validateConfigured(layout, value);
}

/**
 * The registry as written, without the configuration check, which a rename or removal in
 * progress may fail; undefined without a registry file.
 */
export function writtenRegistry(layout: Pick<Layout, "registryFile">): Registry | undefined {
  const value = readRegistryValue(layout);
  return value === undefined ? undefined : validateRegistry(undefined, value);
}

/** The names of the role's sessions, the lead first, as the registry has them now. */
export function sessionNamesAt(layout: Layout, address: string): string[] {
  return sessionsAt(readRegistry(layout), address).map(({ name }) => name);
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
  mkdirSync(layout.varDir, { mode: 0o700, recursive: true });
  function lockedWrite() {
    removeStaleTemps(layout.registryFile);
    return write();
  }
  if (options.held !== undefined) {
    if (options.held.path !== layout.registryLock) {
      throw new LockError(options.held.path, `is not ${layout.registryLock}`);
    }
    return lockedWrite();
  }
  return withLock(layout.registryLock, lockedWrite, {
    timeoutSeconds: options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
  });
}

/** `draft`, changed from `current`, as the next revision at `clock`. Callers hold the lock. */
function revised(clock: Clock, layout: Layout, current: Registry, draft: RegistryDraft): Registry {
  draft.revision = current.revision + 1;
  draft.updatedAt = clock().toISOString();
  return validateRegistry(layout.config, draft);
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
 * Rejects with RevisionConflict when the stored revision is not `expectedRevision`, unless that is
 * null, and with a ValidationError when the result is invalid; either way the file is unchanged.
 * `mutate` changes the draft in place; revision and updatedAt, from `clock`, are set here.
 */
export function updateRegistry(
  clock: Clock,
  layout: Layout,
  expectedRevision: number | null,
  mutate: (draft: RegistryDraft) => void,
  options: UpdateOptions = {},
): Registry {
  return lockAndWrite(layout, options, () => {
    const current = readRegistry(layout);
    if (expectedRevision !== null && current.revision !== expectedRevision) {
      throw new RevisionConflict(expectedRevision, current.revision);
    }
    const draft = structuredClone(current) as RegistryDraft;
    mutate(draft);
    return persist(layout, options, revised(clock, layout, current, draft));
  });
}

/** Current names for the roles a registry records. */
interface RegistryRenames {
  readonly address: (name: string) => string;
  readonly session: (name: string) => string;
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
    const current = writtenRegistry(layout);
    if (current === undefined) {
      return undefined;
    }
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new RevisionConflict(expectedRevision, current.revision);
    }
    const draft = structuredClone(current) as RegistryDraft;
    change(draft);
    if (isDeepStrictEqual(draft, current)) {
      return validateRegistry(layout.config, current);
    }
    return persist(layout, options, revised(clock, layout, current, draft));
  });
}

/** Rename the roles of sessions under the registry lock, once `layout.config` names them. */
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
      for (const session of draft.sessions) {
        session.address = renames.address(session.address);
        session.name = renames.session(session.name);
      }
    },
    options,
  );
}

/** Whether an address belongs to `project`: the project itself or `PROJECT/ROLE`. */
export function projectKey(project: string, key: string): boolean {
  return key === project || key.startsWith(`${project}/`);
}

/** Remove the sessions whose address `leaves` under the registry lock; see `rewriteRegistry`. */
export function removeFromRegistry(
  clock: Clock,
  layout: Layout,
  expectedRevision: number | undefined,
  leaves: (address: string) => boolean,
  options: UpdateOptions = {},
): Registry | undefined {
  return rewriteRegistry(
    clock,
    layout,
    expectedRevision,
    (draft) => {
      draft.sessions = draft.sessions.filter(({ address }) => !leaves(address));
    },
    options,
  );
}
