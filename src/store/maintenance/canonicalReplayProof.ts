import { isRecord } from "../../core/encoding/pyjson.ts";
import type { Store } from "../db.ts";
import { canonicalJson, sha256 } from "../eventCodec.ts";
import type { Cell, ProjectionRow } from "../projectionIndex.ts";
import { ensure, StoreError } from "../types.ts";

const ROLE_FIELDS = {
  decisions: ["role", "by"],
  holds: ["role"],
  messages: ["from_role", "to_role"],
  policy_holds: ["issuer"],
  questions: ["role"],
} as const;

type Table = keyof typeof ROLE_FIELDS;
type ReplayStore = Pick<Store, "index" | "eventAt">;

function role<T>(value: T): T | string {
  return value === "game-coordinator" ? "games-workspace" : value;
}

function heldScope(value: string): string {
  return value === "role:game-coordinator"
    ? "role:games-workspace"
    : value.replace(/^game:/, "app:");
}

function normaliseOwner(value: string, rename: boolean): string {
  const parsed: unknown = JSON.parse(value);
  ensure(isRecord(parsed), "conversion-message-owner-shape");
  return canonicalJson(rename ? { ...parsed, owner: role(parsed.owner) } : parsed);
}

function normaliseMessageOwners(row: Record<string, Cell>, rename: boolean): void {
  for (const field of ["retention", "transfer"]) {
    const value = row[field];
    if (typeof value === "string") {
      row[field] = normaliseOwner(value, rename);
    }
  }
}

function expectedRow(
  table: Table,
  row: ProjectionRow,
  source: ReplayStore,
  converted: ReplayStore,
): ProjectionRow {
  const expected: Record<string, Cell> = { ...row };
  for (const key of ROLE_FIELDS[table]) {
    expected[key] = role(row[key] ?? null);
  }
  if ((table === "holds" || table === "policy_holds") && typeof row.scope === "string") {
    expected.scope = heldScope(row.scope);
  }
  if (table === "holds" && typeof row.set_seq === "number") {
    const before = source.eventAt(row.set_seq);
    const after = converted.eventAt(row.set_seq);
    if (before?.kind === "hold.set" && before.payload.id === row.id) {
      ensure(
        after?.kind === before.kind && typeof after.payload.id === "string",
        "conversion-hold-identity",
      );
      expected.id = after.payload.id;
    }
  }
  if (table === "messages") {
    normaliseMessageOwners(expected, true);
  }
  return expected;
}

/** Prove that the detached replay preserves complete protected records under the typed rename. */
export function proveCanonicalControlState(source: ReplayStore, converted: ReplayStore) {
  const tables = Object.keys(ROLE_FIELDS) as Table[];
  return Object.fromEntries(
    tables.map((table) => {
      const before = source.index.rows(table);
      const after = converted.index.rows(table);
      ensure(before.length === after.length, "conversion-control-count");
      const indexed = new Map(after.map((row) => [row.id, row]));
      const rows = before.map((row) => {
        const expected = expectedRow(table, row, source, converted);
        const actual = indexed.get(expected.id);
        const normal = actual === undefined ? undefined : { ...actual };
        if (table === "messages" && normal !== undefined) {
          normaliseMessageOwners(normal, false);
        }
        if (normal === undefined || canonicalJson(normal) !== canonicalJson(expected)) {
          throw new StoreError("conversion-control-mismatch", `${table}:${String(row.id)}`);
        }
        return sha256(canonicalJson(expected));
      });
      return [table, { digest: sha256(canonicalJson(rows.sort())), records: rows.length }];
    }),
  );
}
