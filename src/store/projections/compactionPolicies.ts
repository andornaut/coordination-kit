// Standing closed-history policies with their original issuer and latest revision.
import {
  type ClosedHistoryPolicy,
  nextClosedHistoryPolicy,
  POLICY_REVOKED,
  POLICY_SET,
} from "../files/compaction/closedHistoryPolicy.ts";
import type { ProjectionIndex } from "../projectionIndex.ts";
import type { Projection, StoredEvent } from "../types.ts";

export const COMPACTION_POLICIES_TABLE = "compaction_policies";

function apply(index: ProjectionIndex, event: StoredEvent): void {
  const key = [typeof event.payload.id === "string" ? event.payload.id : null];
  const previous = index.get(COMPACTION_POLICIES_TABLE, key) as ClosedHistoryPolicy | undefined;
  index.put(COMPACTION_POLICIES_TABLE, key, { ...nextClosedHistoryPolicy(previous, event) });
}

export const COMPACTION_POLICIES_PROJECTION: Projection = {
  apply: { [POLICY_REVOKED]: apply, [POLICY_SET]: apply },
  tables: [COMPACTION_POLICIES_TABLE],
};
