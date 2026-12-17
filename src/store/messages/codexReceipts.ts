// A Codex wake receipt is the at-most-once record of one native queue add, kept at
// `<state>/wake/codex/<wake>.json` beside the `.lock` that serialises it. Once the wake's
// completion is stored, nothing sends that wake again: an operation that finds the receipt absent
// reads the stored proof instead. So a stored completion makes the files redundant, and removing
// them needs no lock.
import { lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import type { Layout } from "../../core/configuration/layout.ts";
import { fsyncDirectory } from "../../core/files/durable.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { storeRoot } from "../db.ts";
import { sha256 } from "../eventCodec.ts";
import type { StoredEvent } from "../types.ts";
import { codexWakeProof } from "./codexWakeProof.ts";

const RECEIPT_NAME = /^([0-9a-f-]{36})\.json(\.lock)?$/;

/** The directory holding the Codex wake receipts. */
export function codexReceiptDirectory(layout: Layout): string {
  return join(storeRoot(layout), "wake", "codex");
}

function regularFile(path: string): boolean | undefined {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  return stats === undefined ? undefined : stats.isFile();
}

/**
 * The files of one wake that its stored completion makes redundant: a receipt whose bytes match the
 * completion's proof, with its lock, or a lone lock once the outcome is known. A receipt the proof
 * does not match, and the files of an ambiguous wake, stay.
 */
function redundantFiles(directory: string, wake: string, completion: StoredEvent | undefined) {
  if (completion === undefined) {
    return [];
  }
  const receipt = join(directory, `${wake}.json`);
  const lock = `${receipt}.lock`;
  const lockPresent = regularFile(lock) === true;
  const receiptPresent = regularFile(receipt);
  if (receiptPresent === false) {
    return [];
  }
  if (receiptPresent === true) {
    const proof = codexWakeProof(completion);
    if (proof === undefined || sha256(readFileSync(receipt)) !== proof.receiptSha256) {
      return [];
    }
    return lockPresent ? [receipt, lock] : [receipt];
  }
  return lockPresent && completion.payload.outcome !== "ambiguous" ? [lock] : [];
}

function remove(directory: string, paths: readonly string[]): void {
  for (const path of paths) {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  if (paths.length > 0) {
    fsyncDirectory(directory);
  }
}

/** Remove the receipt files that the wake's stored completion makes redundant. */
export function removeCompletedCodexReceipt(
  directory: string,
  wake: string,
  completion: StoredEvent | undefined,
): void {
  remove(directory, redundantFiles(directory, wake, completion));
}

export interface ReceiptSweep {
  /** Receipts removed, or that `apply` would remove. */
  readonly receipts: number;
  /** Locks removed, or that `apply` would remove. */
  readonly locks: number;
  /** Wakes whose files stay: no stored completion, an ambiguous outcome or unmatched bytes. */
  readonly kept: number;
}

/** Find, and with `apply` remove, every receipt and lock a stored completion makes redundant. */
export function sweepCodexReceipts(
  event: (key: string) => StoredEvent | undefined,
  directory: string,
  apply: boolean,
): ReceiptSweep {
  const folder = lstatSync(directory, { throwIfNoEntry: false });
  if (folder === undefined || !folder.isDirectory() || realpathSync(directory) !== directory) {
    return { kept: 0, locks: 0, receipts: 0 };
  }
  const wakes = new Set<string>();
  for (const name of readdirSync(directory)) {
    const wake = RECEIPT_NAME.exec(name)?.[1];
    if (wake !== undefined && isCanonicalUuid(wake)) {
      wakes.add(wake);
    }
  }
  let receipts = 0;
  let locks = 0;
  let kept = 0;
  const removed: string[] = [];
  for (const wake of [...wakes].sort()) {
    const files = redundantFiles(directory, wake, event(`wake.completed:${wake}`));
    const receipt = files.filter((path) => path.endsWith(".json")).length;
    receipts += receipt;
    locks += files.length - receipt;
    const present = [`${wake}.json`, `${wake}.json.lock`].filter(
      (name) => regularFile(join(directory, name)) !== undefined,
    ).length;
    if (files.length < present) {
      kept += 1;
    }
    removed.push(...files);
  }
  if (apply) {
    remove(directory, removed);
  }
  return { kept, locks, receipts };
}
