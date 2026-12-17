// The origin receipt remains the cutover authority. A checkout move adds a prepared intent and an
// active marker in the state directory.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { isRecord } from "../encoding/pyjson.ts";
import { isCanonicalUuid } from "../ids.ts";
import type { Layout } from "./layout.ts";

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export class CheckoutBindingError extends Error {}

function ensure(ok: unknown, code: string): asserts ok {
  if (!ok) {
    throw new CheckoutBindingError(code);
  }
}

function directoryId(path: string) {
  const stat = lstatSync(path, { bigint: true });
  ensure(stat.isDirectory() && realpathSync(path) === path, "rebind-directory");
  return `${stat.dev}:${stat.ino}`;
}

function regularBytes(path: string): Buffer | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return undefined;
  }
  ensure(stat.isFile() && stat.nlink === 1 && realpathSync(path) === path, "rebind-file");
  return readFileSync(path);
}

function fileDigest(path: string) {
  const bytes = regularBytes(path);
  ensure(bytes, "rebind-file");
  return sha256(bytes);
}

/** A rebind's active marker and its prepared intent, both in the state directory. */
function bindingFiles(layout: Layout, id: string) {
  return {
    active: join(layout.varDir, "checkout-rebind.json"),
    prepared: join(layout.varDir, `checkout-rebind-${id}.json`),
  };
}

/** The identity a rebind records, less the external state root and its pointer. */
function checkoutIdentity(layout: Layout) {
  const path = join(layout.varDir, "coordination");
  return {
    authoritySha256: fileDigest(join(layout.varDir, "coordination-authority.json")),
    checkout: directoryId(layout.root),
    git: directoryId(join(layout.root, ".git")),
    journal: directoryId(path),
    runtime: directoryId(layout.varDir),
    sourceFenceSha256: fileDigest(join(path, "source-fence.json")),
  };
}

function activeBytes(preparedSha256: string) {
  return Buffer.from(`${JSON.stringify({ phase: "active", preparedSha256, schema: 1 })}\n`);
}

function retiredCheckout(path: string): boolean {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (!old) {
    return true;
  }
  if (!old.isDirectory() || realpathSync(path) !== path) {
    return false;
  }
  // Codex can recreate an attachment directory using the old conversation's cwd.
  return readdirSync(path, { withFileTypes: true }).every(
    (entry) => entry.name === ".codex-attachments" && entry.isDirectory(),
  );
}

/**
 * Whether an earlier checkout rebind moved the receipt's checkout here. Its prepared intent was
 * written to an external state root and moves into the state directory with that root's records.
 */
export function rebound(layout: Layout, receipt: { readonly id: string; readonly root: string }) {
  const paths = bindingFiles(layout, receipt.id);
  const active = regularBytes(paths.active);
  const prepared = regularBytes(paths.prepared);
  if (!active && !prepared) {
    return false;
  }
  ensure(active && prepared && active.equals(activeBytes(sha256(prepared))), "rebind-incomplete");
  const record: unknown = JSON.parse(prepared.toString("utf8"));
  ensure(
    isRecord(record) &&
      record.schema === 1 &&
      record.phase === "prepared" &&
      record.from === receipt.root &&
      record.to === layout.root &&
      retiredCheckout(receipt.root) &&
      isRecord(record.identity) &&
      Object.entries(checkoutIdentity(layout)).every(([key, value]) =>
        equal((record.identity as Record<string, unknown>)[key], value),
      ),
    "rebind-binding",
  );
  return true;
}

/** Previous root only when the active rebind and original authority agree. */
export function verifiedCheckoutOrigin(layout: Layout): string | undefined {
  ensure(lstatSync(layout.root, { throwIfNoEntry: false })?.isDirectory(), "rebind-root");
  const marker = regularBytes(join(layout.varDir, "coordination-authority.json"));
  if (!marker) {
    ensure(!regularBytes(join(layout.varDir, "checkout-rebind.json")), "rebind-incomplete");
    return undefined;
  }
  const receipt: unknown = JSON.parse(marker.toString("utf8"));
  ensure(
    isRecord(receipt) && isCanonicalUuid(receipt.id) && typeof receipt.root === "string",
    "rebind-authority",
  );
  if (rebound(layout, { id: receipt.id, root: receipt.root })) {
    return receipt.root;
  }
  ensure(layout.root === receipt.root, "rebind-root");
  return undefined;
}

/** Both registry write paths must stop at an outstanding move, including old checkouts. */
export function assertRegistryCheckout(layout: Layout): void {
  verifiedCheckoutOrigin(layout);
}
