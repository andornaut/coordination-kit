// Detached conversion of qualified review files. The caller selects and verifies the inputs.
import { type DirectRoleRoute, validateRoleRoute } from "../../adapters/shared/route.ts";
import { REASON_TOKENS, type ReviewResult } from "../../core/cli/outcome.ts";
import { validateReportsConfig } from "../../core/configuration/delivery.ts";
import { appRoleKeys, roleKeys, type WorkspaceConfig } from "../../core/configuration/layout.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { ID_PATTERN } from "../../core/validate.ts";
import { ensure } from "../types.ts";

interface QualifiedReviewHost {
  readonly appId: string;
  readonly deliveryConfig: unknown;
}

/** Materialise the recipient from the detached host's qualified delivery configuration. */
export function convertReviewRoute(
  config: WorkspaceConfig,
  registeredRoles: ReadonlySet<string>,
  host: QualifiedReviewHost,
  route: unknown,
  renamedRole?: string,
): DirectRoleRoute {
  ensure(
    isRecord(route) &&
      Object.keys(route).sort().join(",") === "host,schema,state,targets" &&
      route.schema === 2 &&
      route.host === host.appId &&
      Object.hasOwn(config.apps, host.appId),
    "conversion-review-route-invalid",
  );
  const { recipient } = validateReportsConfig(host.deliveryConfig).reports;
  const eligible = [...appRoleKeys(config, host.appId), ...config.sharedRoles];
  ensure(
    registeredRoles.has(recipient) && eligible.includes(recipient),
    "conversion-review-recipient-unqualified",
  );

  const canonicalRole = "games-workspace";
  if (renamedRole !== undefined) {
    const configured = roleKeys(config);
    ensure(
      registeredRoles.has(renamedRole) && configured.includes(renamedRole),
      "conversion-review-role-unqualified",
    );
    ensure(
      renamedRole === canonicalRole ||
        (!registeredRoles.has(canonicalRole) && !configured.includes(canonicalRole)),
      "conversion-review-role-collision",
    );
  }
  const mapRole = (role: string) => (role === renamedRole ? canonicalRole : role);
  const converted = validateRoleRoute(
    config,
    { ...route, recipient: mapRole(recipient), schema: 3 },
    "app",
    undefined,
    mapRole,
  );
  ensure(
    converted.state !== "active" || !converted.targets.includes(converted.recipient),
    "conversion-review-recipient-is-target",
  );
  return converted;
}

interface ReviewReference {
  readonly hash: string;
  readonly result: ReviewResult;
}

/** Old and new briefs independently verified by the caller against their respective journals. */
export interface VerifiedReviewEvents {
  readonly old: ReviewReference;
  readonly new: ReviewReference;
}

export type VerifiedReviewEventMap = ReadonlyMap<string, ReadonlyMap<number, VerifiedReviewEvents>>;

interface ReceiptIdentity {
  readonly appId: string;
  readonly kind: "review-deliver";
  readonly slot: number;
}

export type CanonicalReviewReceipt =
  | (ReceiptIdentity & ReviewResult & { readonly schema: 1 })
  | (ReceiptIdentity & { readonly schema: 2; readonly briefHash: string });

const HASH = /^[a-f0-9]{64}$/;
const STATUSES = ["delivered", "deferred", "skipped"];

function sameResult(left: ReviewResult, right: ReviewResult): boolean {
  return (
    left.status === right.status && left.reason === right.reason && left.detail === right.detail
  );
}

function receiptFor(
  identity: ReceiptIdentity,
  value: unknown,
  events: VerifiedReviewEvents | undefined,
): { receipt: CanonicalReviewReceipt; result: ReviewResult } {
  ensure(
    isRecord(value) && value.kind === identity.kind && value.slot === identity.slot,
    "conversion-review-receipt-invalid",
  );
  const idKey = Object.hasOwn(value, "game") ? "game" : "appId";
  ensure(value[idKey] === identity.appId, "conversion-review-receipt-app-mismatch");
  const keys = Object.keys(value).sort().join(",");
  if (value.schema === 1) {
    ensure(
      keys === [idKey, "detail", "kind", "reason", "schema", "slot", "status"].sort().join(",") &&
        typeof value.detail === "string" &&
        typeof value.status === "string" &&
        STATUSES.includes(value.status) &&
        (value.reason === null || REASON_TOKENS.some((token) => token === value.reason)),
      "conversion-review-receipt-invalid",
    );
    const result = {
      detail: value.detail,
      reason: value.reason,
      status: value.status,
    } as ReviewResult;
    return { receipt: { ...identity, ...result, schema: 1 }, result };
  }

  ensure(
    value.schema === 2 &&
      keys === [idKey, "briefHash", "kind", "schema", "slot"].sort().join(",") &&
      typeof value.briefHash === "string" &&
      HASH.test(value.briefHash),
    "conversion-review-receipt-invalid",
  );
  ensure(
    events !== undefined &&
      HASH.test(events.old.hash) &&
      HASH.test(events.new.hash) &&
      (value.briefHash === events.old.hash || value.briefHash === events.new.hash) &&
      events.old.result.status === "delivered" &&
      events.old.result.reason === null &&
      typeof events.old.result.detail === "string" &&
      sameResult(events.old.result, events.new.result),
    "conversion-review-reference-unverified",
  );
  return {
    receipt: { ...identity, briefHash: events.new.hash, schema: 2 },
    result: events.new.result,
  };
}

/** Merge one app's detached receipt directories, keyed by the numeric slot from each filename. */
export function mergeReviewReceipts(
  appId: string,
  legacy: ReadonlyMap<number, unknown>,
  current: ReadonlyMap<number, unknown>,
  verifiedEvents: VerifiedReviewEventMap,
): ReadonlyMap<number, CanonicalReviewReceipt> {
  ensure(ID_PATTERN.test(appId), "conversion-review-receipt-app-mismatch");
  const merged = new Map<number, CanonicalReviewReceipt>();
  const slots = new Set([...legacy.keys(), ...current.keys()]);
  const events = verifiedEvents.get(appId);
  for (const slot of slots) {
    ensure(Number.isSafeInteger(slot) && slot >= 0, "conversion-review-slot-invalid");
    const identity = { appId, kind: "review-deliver", slot } as const;
    const proof = events?.get(slot);
    const before = legacy.has(slot) ? receiptFor(identity, legacy.get(slot), proof) : undefined;
    const after = current.has(slot) ? receiptFor(identity, current.get(slot), proof) : undefined;
    if (before !== undefined && after !== undefined) {
      ensure(sameResult(before.result, after.result), "conversion-review-receipt-collision");
    }
    const receipt =
      after?.receipt.schema === 2
        ? after.receipt
        : before?.receipt.schema === 2
          ? before.receipt
          : (after?.receipt ?? before?.receipt);
    if (receipt !== undefined) {
      merged.set(slot, receipt);
    }
  }
  return merged;
}
