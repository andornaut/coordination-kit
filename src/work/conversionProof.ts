// Independent portable oracle. No registry resolver, event converter, filesystem or Git calls.
import { isRecord } from "../core/encoding/pyjson.ts";
import { canonicalJson, sha256 } from "../store/eventCodec.ts";
import { ensure, StoreError } from "../store/types.ts";
import { compact, type Entry, type Item, type Journal, validate } from "./journal.ts";

export interface PortablePair {
  readonly repository: string;
  readonly source: Journal;
  readonly converted: Journal;
  /** Required for task validation. Shared work uses committed work-file admission separately. */
  readonly roles?: readonly string[];
  /** Complete pre-compaction histories keyed by ID, for validating and rebuilding receipts. */
  readonly histories?: ReadonlyMap<string, Item>;
}

const digest = (value: unknown) => sha256(canonicalJson(value));
const rename = (value: string) => (value === "game-coordinator" ? "games-workspace" : value);
function previousParent({ data, kind }: Entry) {
  const parent = data.parent;
  return kind === "work.started" && isRecord(parent) && parent.repository === "game-coordinator"
    ? parent
    : undefined;
}

function expectedEntry(entry: Entry): Entry {
  const data = { ...entry.data };
  for (const key of ["owner", "blockOwner"]) {
    const value = data[key];
    if (typeof value === "string") {
      data[key] = rename(value);
    }
  }
  const parent = previousParent(entry);
  if (parent) {
    data.parent = { ...parent, repository: "games-workspace" };
  }
  return { ...entry, data, role: entry.role === null ? null : rename(entry.role) };
}

function expectedItem(pair: PortablePair, item: Item): Item {
  if (item.receipt === undefined) {
    return { ...item, entries: item.entries.map(expectedEntry) };
  }
  const history = pair.histories?.get(item.id);
  ensure(
    history &&
      history.receipt === undefined &&
      canonicalJson(compact(history)) === canonicalJson(item),
    "conversion-receipt-unverified",
  );

  return compact({ ...history, entries: history.entries.map(expectedEntry) });
}

function checkItem(pair: PortablePair, id: string) {
  const source = pair.source.get(id)!;
  const actual = pair.converted.get(id);
  const expected = expectedItem(pair, source);
  if (!actual || canonicalJson(expected) !== canonicalJson(actual)) {
    const index = expected.entries.findIndex(
      (entry, i) =>
        !actual?.entries[i] || canonicalJson(entry) !== canonicalJson(actual.entries[i]),
    );
    throw new StoreError(
      "conversion-portable-mismatch",
      `${pair.repository}:${id}:${String(index)}`,
    );
  }
  const bytes = canonicalJson(actual);
  ensure(
    !/game-coordinator|var\/games\/|var\/game-dev|\.coordination-kit\/game-dev|handoffs\/games\//.test(
      bytes,
    ) && !/"(?:game|gameId|games)":/.test(bytes),
    "conversion-portable-legacy",
  );
  ensure(
    Object.keys(actual).every((key) =>
      ["entries", "id", "receipt", "repository", "schema"].includes(key),
    ),
    "conversion-portable-field",
  );
  const changedEntries = source.entries.filter(
    (entry, i) => canonicalJson(entry) !== canonicalJson(expected.entries[i]),
  ).length;
  return {
    actual: sha256(bytes),
    changedEntries,
    entries: actual.entries.length,
    expected: digest(expected),
    id,
    parentReferences: source.entries.filter(previousParent).length,
    source: digest(source),
  };
}

export interface ConversionCounts {
  readonly repositories: number;
  readonly items: number;
  readonly entries: number;
}

/** Counts refer to distinct changed entries, items and repositories. Digests include unchanged items. */
export function provePortableConversion(
  pairs: readonly PortablePair[],
  required?: ConversionCounts,
) {
  const byName = new Map(pairs.map((pair) => [pair.repository, pair]));
  ensure(byName.size === pairs.length, "conversion-duplicate-repository");
  const changed = { entries: 0, items: 0, repositories: 0 };
  const repositories = [...byName.keys()].sort().map((repository) => {
    const pair = byName.get(repository)!;
    validate(pair.source, repository, pair.roles);
    if (pair.histories) {
      const histories = new Map(pair.source);
      for (const [id, item] of pair.histories) {
        ensure(pair.source.has(id), "conversion-unknown-history");
        histories.set(id, item);
      }
      validate(histories, repository, pair.roles);
    }
    validate(pair.converted, repository, pair.roles?.map(rename));
    ensure(pair.source.size === pair.converted.size, "conversion-item-count");
    const items = [...pair.source.keys()].sort().map((id) => checkItem(pair, id));
    const affected = items.filter((item) => item.source !== item.actual);
    if (affected.length) {
      changed.repositories++;
    }
    changed.items += affected.length;
    for (const item of affected) {
      changed.entries += item.changedEntries;
    }
    return {
      items,
      parentReferences: items.reduce((sum, item) => sum + item.parentReferences, 0),
      repository,
    };
  });
  if (required) {
    ensure(canonicalJson(required) === canonicalJson(changed), "conversion-cohort-mismatch");
  }
  const manifest = (key: "actual" | "source" | "expected") =>
    digest(
      repositories.map(({ items, repository }) => [
        repository,
        items.map((item) => [item.id, item[key]]),
      ]),
    );
  return {
    actual: manifest("actual"),
    changed,
    expected: manifest("expected"),
    parentReferences: repositories.reduce((sum, repo) => sum + repo.parentReferences, 0),
    repositories,
    source: manifest("source"),
  };
}
