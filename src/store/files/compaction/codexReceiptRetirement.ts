import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";

import type { Layout } from "../../../core/configuration/layout.ts";
import { fsyncDirectory } from "../../../core/files/durable.ts";
import { holdLock, LockBusy } from "../../../core/files/lock.ts";
import { isCanonicalUuid } from "../../../core/ids.ts";
import { Store, type StoreContext, storeRoot } from "../../db.ts";
import { sha256 } from "../../eventCodec.ts";
import { codexWakeProof } from "../../messages/codexWakeProof.ts";
import { ensure, StoreError } from "../../types.ts";
import { digest } from "./checkpoint.ts";
import { generationResetScope } from "./generationResetScope.ts";
import { activeSelection, readCommittedFileCheckpoint, sameSelection } from "./generationSource.ts";

function fileDigest(path: string): string | undefined {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (before === undefined) {
    return undefined;
  }
  ensure(before.isFile() && before.nlink === 1n, "codex-receipt-path-invalid");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    ensure(
      named?.dev === before.dev &&
        named.ino === before.ino &&
        after.dev === before.dev &&
        after.ino === before.ino &&
        after.mtimeNs === before.mtimeNs &&
        after.ctimeNs === before.ctimeNs &&
        after.nlink === 1n &&
        named.ctimeNs === after.ctimeNs,
      "codex-receipt-changed",
    );
    return sha256(bytes);
  } finally {
    closeSync(fd);
  }
}

/**
 * Preview or apply the retirement of one checkpointed, inactive UUID under its existing lock. A
 * receipt already gone, with its lock, is a successful no-op.
 *
 * CLEANUP (added 2026-12-17): `store prune --retire-wake-receipt` is deprecated, because a wake
 * now removes its own receipt once its completion is stored and `store prune` removes the
 * receipts earlier releases left. Remove this module and the option in Coordination Kit 21.
 */
export function retireCodexWakeReceipt(
  context: Pick<StoreContext, "env">,
  layout: Layout,
  journalRoot: string,
  wake: string,
  apply?: { readonly planDigest: string },
) {
  ensure(isCanonicalUuid(wake), "invalid-codex-wake-id");
  const root = storeRoot(layout);
  const directory = join(root, "wake", "codex");
  const path = join(directory, `${wake}.json`);
  const lockPath = `${path}.lock`;
  const kind = "codex-wake-receipt-retirement";
  if (
    lstatSync(path, { throwIfNoEntry: false }) === undefined &&
    lstatSync(lockPath, { throwIfNoEntry: false }) === undefined
  ) {
    return apply === undefined
      ? { kind, present: false, schema: 1, wake }
      : { alreadyAbsent: true, kind, removed: false, schema: 1, wake };
  }
  ensure(
    lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() &&
      realpathSync(directory) === directory,
    "codex-receipt-path-invalid",
  );
  const lockFile = lstatSync(lockPath, { throwIfNoEntry: false });
  ensure(
    lockFile !== undefined && lockFile.isFile() && lockFile.nlink === 1,
    "codex-receipt-lock-unverified",
  );
  let lock;
  try {
    lock = holdLock(lockPath, { nonBlocking: true, readOnly: true });
  } catch (error) {
    if (error instanceof LockBusy) {
      throw new StoreError("codex-receipt-lock-busy");
    }
    throw error;
  }
  try {
    const liveLock = lstatSync(lockPath, { throwIfNoEntry: false });
    ensure(
      liveLock?.dev === lockFile.dev && liveLock.ino === lockFile.ino && liveLock.nlink === 1,
      "codex-receipt-lock-unverified",
    );
    const selection = activeSelection(journalRoot);
    ensure(selection !== undefined, "codex-receipt-proof-not-checkpointed");
    const checkpoint = readCommittedFileCheckpoint(journalRoot, selection);
    const store = Store.readLayout(context, layout);
    ensure(store !== null, "codex-receipt-journal-unavailable");
    try {
      const event = store.eventByKey(`wake.completed:${wake}`);
      const proof = codexWakeProof(event);
      ensure(event !== undefined && proof !== undefined, "codex-receipt-proof-required");
      const entry = checkpoint.entries[event.seq - 1];
      ensure(
        entry?.event.hash === event.hash && entry.transportRetired !== true,
        "codex-receipt-proof-not-checkpointed",
      );
      ensure(!generationResetScope(store).keepWakeIds.has(wake), "codex-receipt-still-live");
      const plan = {
        completionHash: event.hash,
        receiptSha256: proof.receiptSha256,
        selection,
        wake,
      };
      const planSha256 = digest({ ...plan, journalRoot, stateRoot: root });
      const present = fileDigest(path);
      ensure(present === undefined || present === proof.receiptSha256, "codex-receipt-changed");
      ensure(
        sameSelection(activeSelection(journalRoot), selection),
        "checkpoint-source-head-changed",
      );
      const result = { kind, plan, planSha256, schema: 1 };
      if (apply === undefined) {
        return { ...result, present: present !== undefined };
      }
      ensure(apply.planDigest === planSha256, "codex-receipt-plan-changed");
      if (present !== undefined) {
        unlinkSync(path);
      }
      // The lock goes too: an operation that finds the receipt absent reads the stored proof.
      unlinkSync(lockPath);
      // A prior apply may have stopped after unlinking and before syncing.
      fsyncDirectory(directory);
      return {
        ...result,
        alreadyAbsent: present === undefined,
        removed: present !== undefined,
      };
    } finally {
      store.close();
    }
  } finally {
    lock.release();
  }
}
