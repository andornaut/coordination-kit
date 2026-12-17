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
import { isAbsolute, join, resolve } from "node:path";

import type { Handler } from "../../core/cli/io.ts";
import type { Layout } from "../../core/configuration/layout.ts";
import { withLock } from "../../core/files/lock.ts";
import { systemGit } from "../../core/git.ts";
import { SHA256_HEX } from "../../core/ids.ts";
import { registry, type StoreServiceContext } from "../../store/context.ts";
import { Store, storeRoot } from "../../store/db.ts";
import { canonicalJson, sha256 } from "../../store/eventCodec.ts";
import { fileAuthority } from "../../store/files/authority.ts";
import { retireCodexWakeReceipt } from "../../store/files/compaction/codexReceiptRetirement.ts";
import { qualifyGenerationReset } from "../../store/files/compaction/generationResetProof.ts";
import type { FileCheckpointSource } from "../../store/files/compaction/generationSource.ts";
import {
  applyFileHistoryPrune,
  planFileHistoryPrune,
} from "../../store/files/compaction/historyPrune.ts";
import { codexReceiptDirectory, sweepCodexReceipts } from "../../store/messages/codexReceipts.ts";
import { ensure, StoreError } from "../../store/types.ts";
import { required, text, Usage, type Values } from "../args.ts";
import { storeVerb } from "./context.ts";
import { historyPruneBudget, historyPruneStorageTarget } from "./historyPruneBudget.ts";

export const HISTORY_PRUNE_OPTIONS = {
  "account-path": { multiple: true, type: "string" },
  apply: { type: "boolean" },
  "plan-sha256": { type: "string" },
  "retire-projections": { type: "boolean" },
  "retire-wake-receipt": { type: "string" },
  "target-bytes": { type: "string" },
} as const;

function canonicalPath(path: string): string {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) {
    throw new StoreError("compaction-path-invalid");
  }
  return path;
}

/** The filesystem journal the prune rewrites; a store without one has nothing to prune. */
function fileJournalAuthority(context: StoreServiceContext) {
  const { layout } = context;
  const source = fileAuthority(systemGit(context.env), layout);
  if (source === null) {
    throw new StoreError("compaction-file-authority-required");
  }
  return source;
}

function expectedHash(values: Values, key: string): string {
  const value = required(values, key);
  if (!SHA256_HEX.test(value)) {
    throw new Usage();
  }
  return value;
}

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

/** Earlier releases' per-app review receipt directory under the state directory. */
function reviewReceiptsDir(layout: Layout, id: string): string {
  return join(storeRoot(layout), "review-deliver", id);
}

/** Bind earlier releases' review receipts by their exact bytes. */
function receiptsDigest(layout: Layout): string {
  return hash(
    Object.keys(layout.config.apps)
      .sort()
      .map((id) => ({ id, reviewReceipts: receiptDigests(reviewReceiptsDir(layout, id)) })),
  );
}

export const historyPrune: Handler = storeVerb(
  "store prune",
  HISTORY_PRUNE_OPTIONS,
  (context, values) => {
    const apply = values.apply === true;
    if (!apply && text(values, "plan-sha256") !== undefined) {
      throw new Usage();
    }
    const planDigest = apply ? expectedHash(values, "plan-sha256") : undefined;
    const accounts = values["account-path"];
    const targetText = text(values, "target-bytes");
    const wake = text(values, "retire-wake-receipt");
    if (
      wake !== undefined &&
      (accounts !== undefined || targetText !== undefined || values["retire-projections"] === true)
    ) {
      throw new Usage();
    }
    const targetBytes = targetText === undefined ? undefined : Number(targetText);
    ensure(
      targetBytes === undefined ||
        (Number.isSafeInteger(targetBytes) &&
          targetBytes > 0 &&
          String(targetBytes) === targetText),
      "history-prune-budget-invalid",
    );
    const policy = {
      measureStorage: targetBytes !== undefined || values["retire-projections"] === true,
      retireProjections: values["retire-projections"] === true,
    };
    const paths = Array.isArray(accounts)
      ? [...new Set(accounts.map((path) => canonicalPath(path)))].sort()
      : [];
    const run = () => {
      const { revision } = registry(context);
      const { layout } = context;
      const authority = fileJournalAuthority(context);
      const { path, receipt } = authority;
      if (wake !== undefined) {
        return retireCodexWakeReceipt(
          context,
          layout,
          path,
          wake,
          planDigest === undefined ? undefined : { planDigest },
        );
      }
      // Each removal stands on its own stored completion, so the plan digest does not bind them.
      const wakeReceipts = (remove: boolean) => {
        const store = Store.readLayout(context, layout);
        if (store === null) {
          return { kept: 0, locks: 0, receipts: 0 };
        }
        try {
          return sweepCodexReceipts(
            (key) => store.event(key),
            codexReceiptDirectory(layout),
            remove,
          );
        } finally {
          store.close();
        }
      };
      const capture = (current: typeof authority) =>
        hash({
          accounts: paths,
          authority: current,
          reviewReceipts: receiptsDigest(layout),
          ...(policy.measureStorage ? { measureStorage: true } : {}),
          ...(policy.retireProjections ? { retireProjections: true } : {}),
        });
      const custody = capture(authority);
      const assertCustody = () =>
        ensure(capture(fileJournalAuthority(context)) === custody, "history-prune-custody-changed");
      const qualify = (source: FileCheckpointSource) =>
        qualifyGenerationReset(receipt.head, revision, source);
      const budget = (bytes: number) => historyPruneBudget(layout, path, bytes, paths);
      const kind = "file-history-prune";
      const schema = 1;
      if (planDigest === undefined) {
        const plan = planFileHistoryPrune(path, qualify, custody, policy);
        assertCustody();
        const peak = budget(plan.stagingBytes);
        return {
          budget: peak,
          kind,
          plan,
          planSha256: plan.digest,
          schema,
          wakeReceipts: wakeReceipts(false),
          ...(targetBytes === undefined || plan.storage === undefined
            ? {}
            : {
                target: historyPruneStorageTarget(peak.allocatedBytes, targetBytes, plan.storage),
              }),
        };
      }
      const removed = wakeReceipts(true);
      const result = applyFileHistoryPrune(path, qualify, {
        ...policy,
        assertCustody,
        checkBudget: (bytes) => ensure(budget(bytes).admitted, "history-prune-storage-limit"),
        custody,
        planDigest,
      });
      return { kind, planSha256: planDigest, result, schema, wakeReceipts: removed };
    };
    return withLock(context.layout.registryLock, run, { readOnly: true, timeoutSeconds: 5 });
  },
);
