import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";

import type { Handler } from "../../core/cli/io.ts";
import { gameLayout, type Layout, reviewScope } from "../../core/configuration/layout.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { legacyReviewResultsDir, reviewResultsDir } from "../../review/resultReceipt.ts";
import type { StoreServiceContext } from "../../store/context.ts";
import { canonicalJson, REF, sha256 } from "../../store/eventCodec.ts";
import type {
  CheckpointHead,
  CheckpointSelection,
} from "../../store/files/compaction/checkpoint.ts";
import {
  type PreparedFileHistoryReset,
  prepareFileHistoryReset,
  retireFileHistoryPaths,
  selectFileHistoryReset,
  verifyFileHistoryRetirement,
} from "../../store/files/compaction/generation.ts";
import { qualifyGenerationReset } from "../../store/files/compaction/generationResetProof.ts";
import type { FileCheckpointSource } from "../../store/files/compaction/generationSource.ts";
import { CURSOR_FILE, LOG_FILE } from "../../store/ingest.ts";
import { ensure } from "../../store/types.ts";
import { required, text, Usage, type Values } from "../args.ts";
import {
  canonicalPath,
  externalPath,
  maintenanceLock,
  regularJson,
  restorePath,
  writeReceipt,
} from "./compaction.ts";
import { storeVerb } from "./context.ts";

const HASH = /^[a-f0-9]{64}$/;
const RESET_PLAN_OPTIONS = {
  "native-id": { type: "string" },
  restore: { type: "string" },
} as const;
export const HISTORY_RESET_PLAN_OPTIONS = RESET_PLAN_OPTIONS;
export const HISTORY_RESET_PREPARE_OPTIONS = {
  ...RESET_PLAN_OPTIONS,
  "plan-sha256": { type: "string" },
  receipt: { type: "string" },
} as const;
const RESET_RECEIPT_OPTIONS = {
  ...RESET_PLAN_OPTIONS,
  receipt: { type: "string" },
  "receipt-sha256": { type: "string" },
} as const;
export const HISTORY_RESET_ACTIVATE_OPTIONS = {
  ...RESET_RECEIPT_OPTIONS,
  approval: { type: "string" },
} as const;
export const HISTORY_RESET_RETIRE_OPTIONS = {
  ...HISTORY_RESET_ACTIVATE_OPTIONS,
  apply: { type: "boolean" },
  "retirement-sha256": { type: "string" },
  selection: { type: "string" },
} as const;

function hash(value: unknown): string {
  return sha256(canonicalJson(value));
}

function digestFile(path: string): string | null {
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (prior === undefined) {
    return null;
  }
  ensure(
    prior.isFile() && prior.nlink === 1 && realpathSync(path) === path,
    "reset-artifact-path-invalid",
  );
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    ensure(
      opened.ino === prior.ino && opened.dev === prior.dev && opened.nlink === 1,
      "reset-artifact-changed",
    );
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let size = 0;
    for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
      size += count;
      digest.update(buffer.subarray(0, count));
    }
    const after = fstatSync(fd);
    const named = lstatSync(path, { throwIfNoEntry: false });
    ensure(
      named?.ino === after.ino &&
        named.dev === after.dev &&
        after.size === size &&
        after.mtimeMs === opened.mtimeMs &&
        after.ctimeMs === opened.ctimeMs,
      "reset-artifact-changed",
    );
    return digest.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function receiptDigests(directory: string) {
  const folder = lstatSync(directory, { throwIfNoEntry: false });
  if (folder === undefined) {
    return [];
  }
  ensure(
    folder.isDirectory() && realpathSync(directory) === directory,
    "reset-artifact-path-invalid",
  );
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const digest = digestFile(join(directory, name));
      ensure(digest !== null, "reset-artifact-changed");
      return [name, digest];
    });
}

/** Bind live bus cursors, outboxes and both receipt locations by their exact bytes. */
export function cursorDigest(layout: Layout): string {
  const id = layout.project?.project.id;
  if (id !== undefined) {
    const scope = reviewScope(layout, id);
    const reviewReceipts = receiptDigests(reviewResultsDir(layout, scope));
    return hash(reviewReceipts.length === 0 ? [] : [{ id, reviewReceipts }]);
  }
  return hash(
    Object.keys(layout.config.games)
      .sort()
      .map((id) => {
        const game = gameLayout(layout, id);
        const receipts = receiptDigests(reviewResultsDir(layout, game));
        return {
          cursor: digestFile(join(game.busDir, CURSOR_FILE)),
          id,
          outbox: digestFile(join(game.busDir, LOG_FILE)),
          review: receiptDigests(legacyReviewResultsDir(game)),
          // Keep the old digest for prepared resets while no new receipts exist.
          ...(receipts.length === 0 ? {} : { reviewReceipts: receipts }),
        };
      }),
  );
}

function assertCursors(layout: Layout, expected: string): void {
  ensure(cursorDigest(layout) === expected, "generation-reset-cursors-changed");
}

export function approval(values: Values): string {
  const ref = required(values, "approval");
  if (!REF.test(ref)) {
    throw new Usage();
  }
  return ref;
}

export function expectedHash(values: Values, key: string): string {
  const value = required(values, key);
  if (!HASH.test(value)) {
    throw new Usage();
  }
  return value;
}

interface ResetReceipt {
  readonly kind: "file-history-reset";
  readonly schema: 1;
  readonly restore: string;
  readonly cursors: string;
  readonly planSha256: string;
  readonly prepared: PreparedFileHistoryReset;
}

function validHead(value: unknown): value is CheckpointHead {
  return (
    isRecord(value) &&
    typeof value.hash === "string" &&
    HASH.test(value.hash) &&
    typeof value.seq === "number" &&
    Number.isSafeInteger(value.seq) &&
    value.seq > 0
  );
}

function readReceipt(values: Values, excluded: readonly string[]): ResetReceipt {
  const path = externalPath(canonicalPath(required(values, "receipt")), ...excluded);
  const expected = expectedHash(values, "receipt-sha256");
  const value = regularJson(path);
  ensure(hash(value) === expected, "generation-reset-receipt-mismatch");
  ensure(
    isRecord(value) &&
      value.kind === "file-history-reset" &&
      value.schema === 1 &&
      typeof value.restore === "string" &&
      typeof value.cursors === "string" &&
      HASH.test(value.cursors) &&
      typeof value.planSha256 === "string" &&
      HASH.test(value.planSha256) &&
      isRecord(value.prepared) &&
      isCanonicalUuid(value.prepared.id) &&
      validHead(value.prepared.baseHead) &&
      typeof value.prepared.checkpointDigest === "string" &&
      HASH.test(value.prepared.checkpointDigest) &&
      typeof value.prepared.registryRevision === "number" &&
      Number.isSafeInteger(value.prepared.registryRevision) &&
      typeof value.prepared.restoreDigest === "string" &&
      HASH.test(value.prepared.restoreDigest) &&
      isRecord(value.prepared.retirement) &&
      Array.isArray(value.prepared.retirement.files) &&
      typeof value.prepared.retirement.digest === "string" &&
      HASH.test(value.prepared.retirement.digest),
    "generation-reset-receipt-invalid",
  );
  return value as unknown as ResetReceipt;
}

function plan(context: StoreServiceContext, values: Values, revision: number) {
  const location = restorePath(context, values);
  const cursors = cursorDigest(context.layout);
  let proof: ReturnType<typeof qualifyGenerationReset>["proof"] | undefined;
  const prepared = prepareFileHistoryReset(location.path, location.restored, (source) => {
    const result = qualifyGenerationReset(location.cutover.head, revision, source);
    proof = result.proof;
    return result;
  });
  ensure(proof !== undefined, "generation-reset-replay-mismatch");
  assertCursors(context.layout, cursors);
  const summary = {
    checkpointDigest: prepared.checkpointDigest,
    cursors,
    proof,
    restore: location.restored,
    restoreDigest: prepared.restoreDigest,
    retirement: prepared.retirement,
  };
  return { ...location, cursors, prepared, summary, summarySha256: hash(summary) };
}

export const historyResetPlan: Handler = storeVerb(
  "store history-reset-plan",
  HISTORY_RESET_PLAN_OPTIONS,
  (context, values) =>
    maintenanceLock(context, ({ revision }) => {
      const { summary, summarySha256 } = plan(context, values, revision);
      return { ...summary, kind: "file-history-reset-plan", planSha256: summarySha256, schema: 1 };
    }),
);

export const historyResetPrepare: Handler = storeVerb(
  "store history-reset-prepare",
  HISTORY_RESET_PREPARE_OPTIONS,
  (context, values) =>
    maintenanceLock(context, ({ revision }) => {
      const result = plan(context, values, revision);
      ensure(
        result.summarySha256 === expectedHash(values, "plan-sha256"),
        "generation-reset-plan-changed",
      );
      const path = required(values, "receipt");
      externalPath(canonicalPath(path, dirname(path)), ...result.excluded, result.restored);
      const receipt = {
        cursors: result.cursors,
        kind: "file-history-reset",
        planSha256: result.summarySha256,
        prepared: result.prepared,
        restore: result.restored,
        schema: 1,
      } satisfies ResetReceipt;
      writeReceipt(path, receipt);
      return { ...receipt, receiptSha256: hash(receipt) };
    }),
);

export const historyResetActivate: Handler = storeVerb(
  "store history-reset-activate",
  HISTORY_RESET_ACTIVATE_OPTIONS,
  (context, values) =>
    maintenanceLock(context, ({ revision }) => {
      const location = restorePath(context, values);
      const receipt = readReceipt(values, [...location.excluded, location.restored]);
      const authorized = approval(values);
      ensure(
        receipt.restore === location.restored && receipt.prepared.registryRevision === revision,
        "generation-reset-receipt-mismatch",
      );
      const qualify = (source: FileCheckpointSource) => {
        assertCursors(context.layout, receipt.cursors);
        return qualifyGenerationReset(location.cutover.head, revision, source);
      };
      const selection = selectFileHistoryReset(
        location.path,
        location.restored,
        receipt.prepared,
        qualify,
      );
      return {
        approval: authorized,
        kind: "file-history-reset-selection",
        receiptSha256: hash(receipt),
        schema: 1,
        selection,
      };
    }),
);

function readSelection(
  values: Values,
  excluded: readonly string[],
  receipt: ResetReceipt,
): CheckpointSelection {
  const value = regularJson(
    externalPath(canonicalPath(required(values, "selection")), ...excluded),
  );
  ensure(
    isRecord(value) &&
      value.kind === "file-history-reset-selection" &&
      value.schema === 1 &&
      value.receiptSha256 === hash(receipt) &&
      isRecord(value.selection) &&
      value.selection.id === receipt.prepared.id &&
      typeof value.selection.digest === "string" &&
      HASH.test(value.selection.digest) &&
      validHead(value.selection.head),
    "generation-reset-selection-invalid",
  );
  return value.selection as unknown as CheckpointSelection;
}

export const historyResetRetire: Handler = storeVerb(
  "store history-reset-retire",
  HISTORY_RESET_RETIRE_OPTIONS,
  (context, values) =>
    maintenanceLock(context, ({ revision }) => {
      const location = restorePath(context, values);
      const excluded = [...location.excluded, location.restored];
      const receipt = readReceipt(values, excluded);
      ensure(
        receipt.restore === location.restored && receipt.prepared.registryRevision === revision,
        "generation-reset-receipt-mismatch",
      );
      const selected = readSelection(values, excluded, receipt);
      const cursors = cursorDigest(context.layout);
      const verified = verifyFileHistoryRetirement(
        location.path,
        location.restored,
        receipt.prepared,
        selected,
      );
      assertCursors(context.layout, cursors);
      const retirement = {
        ...verified,
        cursors,
        kind: "file-history-retirement",
        receiptSha256: hash(receipt),
        schema: 1,
      };
      const retirementSha256 = hash(retirement);
      if (values.apply !== true) {
        if (
          text(values, "approval") !== undefined ||
          text(values, "retirement-sha256") !== undefined
        ) {
          throw new Usage();
        }
        return { ...retirement, retirementSha256 };
      }
      const authorized = approval(values);
      ensure(
        retirementSha256 === expectedHash(values, "retirement-sha256"),
        "generation-retirement-plan-changed",
      );
      const result = retireFileHistoryPaths(
        location.path,
        location.restored,
        receipt.prepared,
        verified,
      );
      return { ...retirement, ...result, approval: authorized, retirementSha256 };
    }),
);
