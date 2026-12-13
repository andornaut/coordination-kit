// The origin receipt remains the cutover authority. A move adds two independent witnesses.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

import { isRecord } from "../encoding/pyjson.ts";
import { isCanonicalUuid } from "../ids.ts";
import type { Layout } from "./layout.ts";
import { stateRoot, stateRootConfigPath } from "./stateRoot.ts";

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export class CheckoutBindingError extends Error {}

function ensure(ok: unknown, code: string): asserts ok {
  if (!ok) {
    throw new CheckoutBindingError(code);
  }
}

export function directoryId(path: string) {
  const stat = lstatSync(path, { bigint: true });
  ensure(stat.isDirectory() && realpathSync(path) === path, "rebind-directory");
  return `${stat.dev}:${stat.ino}`;
}

export function regularBytes(path: string): Buffer | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    return undefined;
  }
  ensure(stat.isFile() && stat.nlink === 1 && realpathSync(path) === path, "rebind-file");
  return readFileSync(path);
}

export function fileDigest(path: string) {
  const bytes = regularBytes(path);
  ensure(bytes, "rebind-file");
  return sha256(bytes);
}

export function bindingFiles(layout: Layout, external: string, id: string) {
  return {
    active: join(layout.varDir, "checkout-rebind.json"),
    prepared: join(external, `checkout-rebind-${id}.json`),
  };
}

export function checkoutIdentity(layout: Layout, external: string) {
  const path = join(layout.varDir, "coordination");
  return {
    authoritySha256: fileDigest(join(layout.varDir, "coordination-authority.json")),
    checkout: directoryId(layout.root),
    external: directoryId(external),
    git: directoryId(join(layout.root, ".git")),
    journal: directoryId(path),
    pointerSha256: fileDigest(stateRootConfigPath(layout)),
    runtime: directoryId(layout.varDir),
    sourceFenceSha256: fileDigest(join(path, "source-fence.json")),
  };
}

export function activeBytes(preparedSha256: string) {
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

/** Also check the stationary intent at the old address, even for an unmodified old copy. */
export function rebound(
  layout: Layout,
  legacyPath: string,
  receipt: { readonly id: string; readonly root: string; readonly legacyPath: string },
) {
  const external = dirname(legacyPath);
  const paths = bindingFiles(layout, external, receipt.id);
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
      record.stateRoot === external &&
      receipt.legacyPath === legacyPath &&
      retiredCheckout(receipt.root) &&
      equal(record.identity, checkoutIdentity(layout, external)),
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
    isRecord(receipt) &&
      isCanonicalUuid(receipt.id) &&
      typeof receipt.root === "string" &&
      typeof receipt.legacyPath === "string",
    "rebind-authority",
  );
  const external = stateRoot(layout);
  ensure(
    [external, layout.varDir, join(layout.root, "var")].includes(dirname(receipt.legacyPath)),
    "rebind-state",
  );
  if (
    rebound(layout, join(external, "coordination.db"), {
      id: receipt.id,
      legacyPath: receipt.legacyPath,
      root: receipt.root,
    })
  ) {
    ensure(receipt.legacyPath === join(external, "coordination.db"), "rebind-state");
    return receipt.root;
  }
  ensure(layout.root === receipt.root, "rebind-root");
  return undefined;
}

/** Both registry write paths must stop at an outstanding move, including old checkouts. */
export function assertRegistryCheckout(layout: Layout): void {
  verifiedCheckoutOrigin(layout);
}
