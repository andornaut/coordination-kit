import { isRecord } from "../../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";

const HOUR = 3_600_000;
export const ARCHIVE_FRESH_MS = 4 * HOUR;
export const OBSERVATION_FRESH_MS = 24 * HOUR;
export const MAX_ARCHIVE_CHILDREN = 500;
export const MAX_OBSERVATIONS = 100;

export const THREAD_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "idle",
  "notLoaded",
  "systemError",
]);

export interface WorkerProgressChild {
  readonly childId: string;
  readonly threadStatus: string;
  readonly updatedAt: number;
}

export interface WorkerObservation extends WorkerProgressChild {
  readonly observedAt: string;
}

export interface WorkerArchiveProgress {
  readonly at: string;
  readonly children: readonly WorkerProgressChild[];
  readonly complete: boolean;
  readonly cursor?: string;
}

export interface WorkerProgress {
  readonly archived?: WorkerArchiveProgress;
  readonly observations: readonly WorkerObservation[];
  readonly parentNativeId: string;
  readonly schema: 1;
}

function timestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3,6})?(?:Z|\+00:00)$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

export function recent(at: string, now: number, maxAge: number): boolean {
  const age = now - Date.parse(at);
  return age >= 0 && age < maxAge;
}

/** Opaque native pagination cursor. Persist only a bounded token rather than arbitrary text. */
export function archiveCursor(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._~:/=+-]{1,512}$/.test(value);
}

function child(value: unknown, parent: string): WorkerProgressChild | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { childId, threadStatus, updatedAt } = value;
  return isCanonicalUuid(childId) &&
    childId !== parent &&
    typeof threadStatus === "string" &&
    THREAD_STATUSES.has(threadStatus) &&
    typeof updatedAt === "number" &&
    Number.isSafeInteger(updatedAt)
    ? { childId, threadStatus, updatedAt }
    : undefined;
}

function readChildren<T extends WorkerProgressChild>(
  value: unknown,
  limit: number,
  read: (value: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value) || value.length > limit) {
    return undefined;
  }
  const entries = new Map<string, T>();
  for (const raw of value as unknown[]) {
    const entry = read(raw);
    if (entry === undefined || entries.has(entry.childId)) {
      return undefined;
    }
    entries.set(entry.childId, entry);
  }
  return [...entries.values()];
}

function archive(value: unknown, parent: string): WorkerArchiveProgress | undefined {
  if (!isRecord(value) || !timestamp(value.at) || typeof value.complete !== "boolean") {
    return undefined;
  }
  const children = readChildren(value.children, MAX_ARCHIVE_CHILDREN, (entry) =>
    child(entry, parent),
  );
  const cursor = value.cursor;
  if (
    children === undefined ||
    (cursor !== undefined && (!archiveCursor(cursor) || value.complete))
  ) {
    return undefined;
  }
  return {
    at: value.at,
    children,
    complete: value.complete,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** Bind trusted persisted progress to the current native parent and strip unneeded response data. */
export function workerProgress(value: unknown, parent: string): WorkerProgress | undefined {
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    !isCanonicalUuid(parent) ||
    value.parentNativeId !== parent
  ) {
    return undefined;
  }
  const observations = readChildren(value.observations, MAX_OBSERVATIONS, (entry) => {
    const metadata = child(entry, parent);
    return metadata !== undefined && isRecord(entry) && timestamp(entry.observedAt)
      ? { ...metadata, observedAt: entry.observedAt }
      : undefined;
  });
  if (observations === undefined) {
    return undefined;
  }
  const archived = archive(value.archived, parent);
  return {
    ...(archived === undefined ? {} : { archived }),
    observations,
    parentNativeId: parent,
    schema: 1,
  };
}
