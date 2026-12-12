import type { Handler } from "../../core/cli/io.ts";
import { isCanonicalUuid } from "../../core/ids.ts";
import { storeRoot } from "../../store/db.ts";
import { canonicalJson, sha256 } from "../../store/eventCodec.ts";
import { retireCodexWakeReceipt } from "../../store/files/compaction/codexReceiptRetirement.ts";
import { qualifyGenerationReset } from "../../store/files/compaction/generationResetProof.ts";
import type { FileCheckpointSource } from "../../store/files/compaction/generationSource.ts";
import {
  applyFileHistoryPrune,
  planFileHistoryPrune,
} from "../../store/files/compaction/historyPrune.ts";
import { ensure } from "../../store/types.ts";
import { text, Usage } from "../args.ts";
import { canonicalPath, compactionFileAuthority, maintenanceLock } from "./compaction.ts";
import { storeVerb } from "./context.ts";
import { historyPruneBudget, historyPruneStorageTarget } from "./historyPruneBudget.ts";
import { approval, cursorDigest, expectedHash } from "./historyReset.ts";

export const HISTORY_PRUNE_OPTIONS = {
  "account-path": { multiple: true, type: "string" },
  apply: { type: "boolean" },
  approval: { type: "string" },
  "native-id": { type: "string" },
  "plan-sha256": { type: "string" },
  "retire-projections": { type: "boolean" },
  "retire-retained-body": { type: "string" },
  "retire-wake-receipt": { type: "string" },
  "target-bytes": { type: "string" },
} as const;

export const historyPrune: Handler = storeVerb(
  "store history-prune",
  HISTORY_PRUNE_OPTIONS,
  (context, values) => {
    const apply = values.apply === true;
    if (
      !apply &&
      (text(values, "approval") !== undefined || text(values, "plan-sha256") !== undefined)
    ) {
      throw new Usage();
    }
    const authorization = apply ? approval(values) : undefined;
    const planDigest = apply ? expectedHash(values, "plan-sha256") : undefined;
    const accounts = values["account-path"];
    const targetText = text(values, "target-bytes");
    const wake = text(values, "retire-wake-receipt");
    const retained = text(values, "retire-retained-body");
    if (retained !== undefined && (wake !== undefined || values["retire-projections"] === true)) {
      throw new Usage();
    }
    let exact;
    if (retained !== undefined) {
      const [id, bodySha256, seq, retentionHash, ...extra] = retained.split(":");
      const retentionSeq = Number(seq);
      const hash = /^[a-f0-9]{64}$/;
      if (
        !isCanonicalUuid(id) ||
        bodySha256 === undefined ||
        !hash.test(bodySha256) ||
        !Number.isSafeInteger(retentionSeq) ||
        retentionSeq <= 0 ||
        String(retentionSeq) !== seq ||
        retentionHash === undefined ||
        !hash.test(retentionHash) ||
        extra.length > 0
      ) {
        throw new Usage();
      }
      exact = { bodySha256, id, retentionHash, retentionSeq };
    }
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
    return maintenanceLock(context, values, ({ revision }) => {
      const { layout } = context;
      const authority = compactionFileAuthority(context);
      const { path, receipt } = authority;
      if (wake !== undefined) {
        return retireCodexWakeReceipt(
          context,
          layout,
          path,
          wake,
          planDigest === undefined || authorization === undefined
            ? undefined
            : { approval: authorization, planDigest },
        );
      }
      const capture = (current: typeof authority) =>
        sha256(
          canonicalJson({
            accounts: paths,
            authority: current,
            cursors: cursorDigest(layout),
            ...(exact === undefined ? {} : { exact }),
            ...(policy.measureStorage ? { measureStorage: true } : {}),
            ...(policy.retireProjections ? { retireProjections: true } : {}),
            stateRoot: storeRoot(layout),
          }),
        );
      const custody = capture(authority);
      const assertCustody = () =>
        ensure(
          capture(compactionFileAuthority(context)) === custody,
          "history-prune-custody-changed",
        );
      const qualify = (source: FileCheckpointSource) =>
        qualifyGenerationReset(receipt.head, revision, source, exact);
      const budget = (bytes: number) => historyPruneBudget(layout, path, bytes, paths);
      const kind = "file-history-prune";
      const schema = 1;
      if (planDigest === undefined || authorization === undefined) {
        const plan = planFileHistoryPrune(path, qualify, custody, policy);
        assertCustody();
        const peak = budget(plan.stagingBytes);
        return {
          budget: peak,
          kind,
          plan,
          planSha256: plan.digest,
          schema,
          ...(targetBytes === undefined || plan.storage === undefined
            ? {}
            : {
                target: historyPruneStorageTarget(peak.allocatedBytes, targetBytes, plan.storage),
              }),
        };
      }
      const result = applyFileHistoryPrune(path, qualify, {
        ...policy,
        approval: authorization,
        assertCustody,
        checkBudget: (bytes) => ensure(budget(bytes).admitted, "history-prune-storage-limit"),
        custody,
        planDigest,
      });
      return { approval: authorization, kind, planSha256: planDigest, result, schema };
    });
  },
);
