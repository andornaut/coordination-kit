import fs, {
  closeSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

import { expect, it, vi } from "vitest";

import { gameLayout, loadLayout } from "../../core/configuration/layout.ts";
import { makeFixture, stateRootFixture } from "../../core/testFixtures.ts";
import { historyPruneBudget, historyPruneStorageTarget } from "./historyPruneBudget.ts";

const LIMIT_BYTES = 10_000_000_000;

function file(path: string): string {
  writeFileSync(path, Buffer.alloc(12_288, 1));
  return path;
}

function directory(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

function allocated(paths: readonly string[]): number {
  return paths.reduce((sum, path) => sum + lstatSync(path).blocks * 512, 0);
}

it("accounts for actual blocks across managed trees, sparse files and distinct hard-link inodes", () => {
  const { base, root } = makeFixture();
  const layout = loadLayout(root);
  const external = stateRootFixture(layout);
  const journal = directory(join(layout.varDir, "coordination"));
  const primary = file(join(journal, "journal.jsonl"));
  const duplicate = join(external, "journal-hard-link");
  linkSync(primary, duplicate);
  const sparse = join(journal, "sparse");
  const fd = openSync(sparse, "wx");
  try {
    ftruncateSync(fd, LIMIT_BYTES * 2);
  } finally {
    closeSync(fd);
  }
  const externalProof = file(join(external, "verification"));
  const secondary = directory(join(root, ".coordination-kit"));
  const previousState = file(join(secondary, "old-receipt"));
  const { busDir, stateDir } = gameLayout(layout, "archies-dog-walks");
  const runnerBus = directory(busDir);
  const busRecord = file(join(runnerBus, "events.cursor"));
  const extra = file(join(base, "temporary-checkpoint"));
  const excluded = file(join(base, "attention-unrelated"));
  const alias = join(external, "unrelated-alias");
  symlinkSync(excluded, alias);
  const expected = allocated([
    alias,
    busRecord,
    dirname(stateDir),
    external,
    externalProof,
    extra,
    join(layout.varDir, "work-protocol.json"),
    journal,
    layout.varDir,
    previousState,
    primary,
    runnerBus,
    secondary,
    sparse,
    stateDir,
  ]);

  expect(
    historyPruneBudget(layout, journal, 0, [extra, primary, duplicate, runnerBus, extra]),
  ).toMatchObject({
    additionalBytes: 0,
    admitted: true,
    allocatedBytes: expected,
    headroomBytes: LIMIT_BYTES - expected,
    limitBytes: LIMIT_BYTES,
  });
});

it("uses separate aggregate-budget and journal-filesystem bounds", () => {
  const { root } = makeFixture();
  const layout = loadLayout(root);
  const journal = directory(join(layout.varDir, "coordination"));
  const filesystem = fs.statfsSync(journal, { bigint: true });
  const statfs = vi.spyOn(fs, "statfsSync");
  syncBuiltinESMExports();
  try {
    statfs.mockReturnValue({ ...filesystem, bavail: 20_000_000n, bsize: 4096n });
    const baseline = historyPruneBudget(layout, journal, 0);
    const headroom = LIMIT_BYTES - baseline.allocatedBytes;
    expect(baseline).toMatchObject({
      admitted: true,
      availableBytes: 81_920_000_000,
      headroomBytes: headroom,
      limitBytes: LIMIT_BYTES,
    });
    expect(historyPruneBudget(layout, journal, headroom)).toMatchObject({ admitted: true });
    expect(historyPruneBudget(layout, journal, headroom + 1)).toMatchObject({ admitted: false });

    statfs.mockReturnValue({ ...filesystem, bavail: 2n, bsize: 4096n });
    expect(historyPruneBudget(layout, journal, 8192)).toMatchObject({
      admitted: true,
      availableBytes: 8192,
    });
    expect(historyPruneBudget(layout, journal, 8193)).toMatchObject({ admitted: false });
    expect(() => historyPruneBudget(layout, journal, -1)).toThrow("history-prune-budget-invalid");
    expect(() => historyPruneBudget(layout, journal, 0.5)).toThrow("history-prune-budget-invalid");
  } finally {
    statfs.mockRestore();
    syncBuiltinESMExports();
  }
});

it("rejects explicit aliases, absent paths and source checkout scope without reading their contents", () => {
  const { base, root } = makeFixture();
  const layout = loadLayout(root);
  const journal = directory(join(layout.varDir, "coordination"));
  const alias = join(base, "alias");
  symlinkSync(journal, alias);
  const code = "history-prune-budget-path-invalid";
  expect(() => historyPruneBudget(layout, alias, 0)).toThrow(code);
  expect(() => historyPruneBudget(layout, journal, 0, [alias])).toThrow(code);
  expect(() => historyPruneBudget(layout, journal, 0, [join(alias, "subdir")])).toThrow(code);
  expect(() => historyPruneBudget(layout, journal, 0, [join(base, "missing")])).toThrow(code);
  expect(() => historyPruneBudget(layout, journal, 0, [join(root, "config.json")])).toThrow(code);
  expect(() => historyPruneBudget(layout, journal, 0, [base])).toThrow(code);
  const otherCheckout = directory(join(base, "other-checkout"));
  directory(join(otherCheckout, ".git"));
  expect(() =>
    historyPruneBudget(layout, journal, 0, [file(join(otherCheckout, "unknown"))]),
  ).toThrow(code);
  const { stateDir } = gameLayout(layout, "archies-dog-walks");
  directory(dirname(stateDir));
  symlinkSync(otherCheckout, stateDir);
  expect(() => historyPruneBudget(layout, journal, 0)).toThrow(code);
});

it("reports target attainment separately from a reduction that remains above target", () => {
  const target = 1_000_000_000;
  const projected = (allocatedBytes: number, reclaimableBytes: number, retainedBytes: number) =>
    historyPruneStorageTarget(allocatedBytes, target, { reclaimableBytes, retainedBytes });
  expect(projected(target - 10, 1, 11)).toMatchObject({
    meetsTarget: true,
    projectedBytes: target,
    reducesStorage: false,
  });
  expect(projected(target + 10, 7, 6)).toMatchObject({
    meetsTarget: false,
    projectedBytes: target + 9,
    reducesStorage: true,
  });
});
