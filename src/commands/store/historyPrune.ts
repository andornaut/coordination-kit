import type { Handler } from "../../core/cli/io.ts";
import { storeRoot } from "../../store/db.ts";
import { canonicalJson, sha256 } from "../../store/eventCodec.ts";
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
import { historyPruneBudget } from "./historyPruneBudget.ts";
import { approval, cursorDigest, expectedHash } from "./historyReset.ts";

export const HISTORY_PRUNE_OPTIONS = {
  "account-path": { multiple: true, type: "string" },
  apply: { type: "boolean" },
  approval: { type: "string" },
  "native-id": { type: "string" },
  "plan-sha256": { type: "string" },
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
    const paths = Array.isArray(accounts)
      ? [...new Set(accounts.map((path) => canonicalPath(path)))].sort()
      : [];
    return maintenanceLock(context, values, ({ revision }) => {
      const { layout } = context;
      const authority = compactionFileAuthority(context);
      const { path, receipt } = authority;
      const capture = (current: typeof authority) =>
        sha256(
          canonicalJson({
            accounts: paths,
            authority: current,
            cursors: cursorDigest(layout),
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
        qualifyGenerationReset(receipt.head, revision, source);
      const budget = (bytes: number) => historyPruneBudget(layout, path, bytes, paths);
      const kind = "file-history-prune";
      const schema = 1;
      if (planDigest === undefined || authorization === undefined) {
        const plan = planFileHistoryPrune(path, qualify, custody);
        assertCustody();
        return { budget: budget(plan.stagingBytes), kind, plan, planSha256: plan.digest, schema };
      }
      const result = applyFileHistoryPrune(path, qualify, {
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
