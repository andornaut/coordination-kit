import { linkSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { type CompactionCheckpoint, digest } from "./checkpoint.ts";
import {
  ACTIVE,
  activeSelection,
  generation,
  metadata,
  predecessor,
  readRegular,
  selector,
  tailPath,
} from "./generationSource.ts";

const ID = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";
const HASH = "a".repeat(64);
const DIGEST = "b".repeat(64);
const SELECTION = { digest: DIGEST, head: { hash: HASH, seq: 2 }, id: ID };

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "generation-source-"));
}

const refused = (code: string) => expect.objectContaining({ code });

describe("selector", () => {
  it("returns the selection without its schema", () => {
    expect(selector({ ...SELECTION, schema: 2 })).toEqual(SELECTION);
  });

  it.each([
    ["not an object", null],
    ["schema 1", { ...SELECTION, schema: 1 }],
    ["an ID that is not a canonical UUID", { ...SELECTION, id: ID.toUpperCase(), schema: 2 }],
    ["a digest that is not SHA-256 hex", { ...SELECTION, digest: "B".repeat(64), schema: 2 }],
    ["a head without a hash", { ...SELECTION, head: { seq: 2 }, schema: 2 }],
    ["head sequence 0", { ...SELECTION, head: { hash: HASH, seq: 0 }, schema: 2 }],
    ["a fractional head sequence", { ...SELECTION, head: { hash: HASH, seq: 1.5 }, schema: 2 }],
    ["an extra key", { ...SELECTION, extra: true, schema: 2 }],
    ["an extra head key", { ...SELECTION, head: { at: "x", hash: HASH, seq: 2 }, schema: 2 }],
  ])("refuses %s", (_name, value) => {
    expect(() => selector(value)).toThrow(refused("checkpoint-selector-invalid"));
  });
});

describe("checkpoint paths", () => {
  it("reads a regular file and treats a missing one as absent", () => {
    const root = scratch();
    writeFileSync(join(root, "value.json"), '{"a":1}\n');
    expect(readRegular(join(root, "value.json"))).toEqual({ a: 1 });
    expect(readRegular(join(root, "missing.json"))).toBeUndefined();
  });

  it("refuses a directory or a hard-linked file as checkpoint-path-invalid", () => {
    const root = scratch();
    mkdirSync(join(root, "directory.json"));
    writeFileSync(join(root, "linked.json"), "{}\n");
    linkSync(join(root, "linked.json"), join(root, "second.json"));
    for (const name of ["directory.json", "linked.json"]) {
      expect(() => readRegular(join(root, name))).toThrow(refused("checkpoint-path-invalid"));
    }
  });

  it("selects nothing without a journal directory and refuses a journal that is a file", () => {
    const root = scratch();
    expect(activeSelection(root)).toBeUndefined();
    expect(() => metadata(root)).toThrow(refused("checkpoint-journal-unavailable"));
    writeFileSync(join(root, "journal"), "");
    expect(() => activeSelection(root)).toThrow(refused("checkpoint-path-invalid"));
    expect(() => metadata(root)).toThrow(refused("checkpoint-journal-unavailable"));
  });

  it("reads the active selector, and nothing when the journal holds none", () => {
    const root = scratch();
    mkdirSync(join(root, "journal"));
    expect(activeSelection(root)).toBeUndefined();
    writeFileSync(join(root, "journal", ACTIVE), JSON.stringify({ ...SELECTION, schema: 2 }));
    expect(activeSelection(root)).toEqual(SELECTION);
    expect(tailPath(root, SELECTION)).toBe(join(root, "journal", `tail-${ID}`));
    expect(tailPath(root)).toBe(root);
  });
});

function checkpoint(seq: number, prior?: object): CompactionCheckpoint {
  const head = { hash: HASH, seq };
  return {
    anchor: head,
    entries: [],
    head,
    ...(prior === undefined ? {} : { predecessor: prior }),
    registryRevision: 1,
    schema: 2,
  } as CompactionCheckpoint;
}

describe("predecessor", () => {
  it("returns no predecessor for a first generation and an exact one otherwise", () => {
    expect(predecessor(checkpoint(3))).toBeUndefined();
    expect(predecessor(checkpoint(3, SELECTION))).toEqual(SELECTION);
  });

  it.each([
    ["a head after the checkpoint's", checkpoint(1, SELECTION)],
    ["a stored schema", checkpoint(3, { ...SELECTION, schema: 2 })],
  ])("refuses a predecessor with %s", (_name, value) => {
    expect(() => predecessor(value)).toThrow(refused("checkpoint-predecessor-invalid"));
  });

  it("refuses a generation that names itself as its predecessor", () => {
    const root = scratch();
    mkdirSync(join(root, "journal"));
    const self = checkpoint(3, { ...SELECTION, id: ID });
    writeFileSync(join(root, "journal", `checkpoint-${ID}.json`), JSON.stringify(self));
    const selection = { digest: digest(self), head: self.head, id: ID };
    expect(() => generation(root, selection)).toThrow(refused("checkpoint-predecessor-invalid"));
    const chained = checkpoint(3, { ...SELECTION, id: OTHER });
    writeFileSync(join(root, "journal", `checkpoint-${ID}.json`), JSON.stringify(chained));
    expect(() => generation(root, { ...selection, digest: digest(chained) })).toThrow(
      refused("checkpoint-fence-mismatch"),
    );
  });
});
