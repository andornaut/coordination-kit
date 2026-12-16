import { canonicalJson, sha256 } from "../eventCodec.ts";
import type { CutoverReceipt } from "../files/authority.ts";
import type { CheckpointSelection } from "../files/compaction/checkpoint.ts";
import { ensure } from "../types.ts";

const HASH = /^[0-9a-f]{64}$/;

interface AuthorityProof {
  readonly hashMap: ReadonlyMap<string, string>;
  readonly selection: CheckpointSelection;
}

/** Bind the original import boundary to the qualified canonical journal. */
export function planCanonicalAuthority(source: CutoverReceipt, proof: AuthorityProof) {
  const { hashMap, selection } = proof;
  ensure(
    source.phase === "active" &&
      Number.isSafeInteger(source.head.seq) &&
      source.head.seq > 0 &&
      source.head.seq <= selection.head.seq,
    "conversion-authority-unqualified",
  );
  const hash = hashMap.get(source.head.hash);
  ensure(hash !== undefined && HASH.test(hash), "conversion-authority-anchor-missing");
  const marker: CutoverReceipt = {
    ...source,
    head: { hash, seq: source.head.seq },
    proof: sha256(canonicalJson({ checkpoint: selection, predecessor: source })),
  };
  const witness: CutoverReceipt = { ...marker, phase: "prepared" };
  return { marker, witness };
}
