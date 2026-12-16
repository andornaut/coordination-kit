import { isDeepStrictEqual } from "node:util";

import { activeBytes, type checkoutIdentity } from "../../core/configuration/checkoutBinding.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { canonicalJson, sha256 } from "../eventCodec.ts";
import type { CutoverReceipt } from "../files/authority.ts";
import { ensure } from "../types.ts";

type CheckoutIdentity = ReturnType<typeof checkoutIdentity>;

interface PriorBinding {
  readonly active: Buffer;
  readonly prepared: Buffer;
  readonly authority: CutoverReceipt;
  readonly identity: CheckoutIdentity;
}

interface ConvertedBinding {
  readonly authority: CutoverReceipt;
  readonly identity: CheckoutIdentity;
  readonly configSha256: string;
  readonly registrySha256: string;
  readonly routeSha256: string;
}

const HEX = /^[a-f0-9]{64}$/;

/** Bind measured post-rename files to the prior proven checkout move without changing its origin. */
export function planCanonicalRebind(prior: PriorBinding, next: ConvertedBinding) {
  const previousDigest = sha256(prior.prepared);
  ensure(prior.active.equals(activeBytes(previousDigest)), "conversion-rebind-predecessor");
  const source: unknown = JSON.parse(prior.prepared.toString());
  ensure(
    isRecord(source) &&
      source.schema === 1 &&
      source.phase === "prepared" &&
      source.from === prior.authority.root &&
      typeof source.to === "string" &&
      typeof source.stateRoot === "string" &&
      isDeepStrictEqual(source.identity, prior.identity),
    "conversion-rebind-predecessor",
  );
  ensure(
    next.authority.id === prior.authority.id &&
      next.authority.root === prior.authority.root &&
      next.authority.legacyPath === prior.authority.legacyPath &&
      next.authority.head.seq === prior.authority.head.seq &&
      next.authority.phase === "active",
    "conversion-rebind-origin",
  );
  for (const key of ["checkout", "external", "git", "pointerSha256", "runtime"] as const) {
    ensure(next.identity[key] === prior.identity[key], "conversion-rebind-location");
  }
  ensure(
    [next.configSha256, next.registrySha256, next.routeSha256].every((hash) => HEX.test(hash)),
    "conversion-rebind-digest",
  );
  // Old addresses and their physical identities are historical observations. Preserve
  // the exact predecessor bytes separately; the successor binds the new runtime.
  const prepared = Buffer.from(
    `${canonicalJson({
      configSha256: next.configSha256,
      from: source.from,
      identity: next.identity,
      phase: "prepared",
      previousBindingSha256: previousDigest,
      registrySha256: next.registrySha256,
      routeSha256: next.routeSha256,
      schema: 1,
      stateRoot: source.stateRoot,
      to: source.to,
    })}\n`,
  );
  return { active: activeBytes(sha256(prepared)), prepared, previousDigest };
}
