import { type DirectRoleRoute, validateRoleRoute } from "../../adapters/shared/route.ts";
import {
  roleKeys,
  validateWorkspaceConfig,
  type WorkspaceConfig,
} from "../../core/configuration/layout.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { type Registry, validateRegistry } from "../../registry/schema.ts";
import { ensure } from "../types.ts";
import { canonicalRegistry } from "./canonicalConversion.ts";
import {
  type CanonicalReviewReceipt,
  convertReviewRoute,
  mergeReviewReceipts,
  type VerifiedReviewEventMap,
} from "./canonicalReview.ts";

type AppReceipts = ReadonlyMap<string, ReadonlyMap<number, unknown>>;

export interface CanonicalStageFilesInput {
  readonly config: unknown;
  readonly registry: Parameters<typeof canonicalRegistry>[0];
  readonly route: unknown;
  readonly host: Parameters<typeof convertReviewRoute>[2];
  readonly verifiedEvents: VerifiedReviewEventMap;
  readonly formerReceipts: AppReceipts;
  readonly currentReceipts: AppReceipts;
}

export interface CanonicalStageFiles {
  /** coordination-kit.json */
  readonly config: WorkspaceConfig;
  /** .coordination-kit/registry.json */
  readonly registry: Registry;
  /** .coordination-kit/route.json */
  readonly route: DirectRoleRoute;
  /** review-deliver/<appId>/<slot>.json under the selected state root. */
  readonly receipts: ReadonlyMap<string, ReadonlyMap<number, CanonicalReviewReceipt>>;
}

const FORMER_ROLE = "game-coordinator";
const CANONICAL_ROLE = "games-workspace";

function canonicalConfig(source: WorkspaceConfig): WorkspaceConfig {
  const roles = roleKeys(source);
  ensure(
    !roles.includes(FORMER_ROLE) || !roles.includes(CANONICAL_ROLE),
    "conversion-role-collision",
  );
  const mapRole = (role: string) => (role === FORMER_ROLE ? CANONICAL_ROLE : role);
  const apps = Object.fromEntries(
    Object.entries(source.apps).map(([id, app]) => [id, { ...app, roles: app.roles.map(mapRole) }]),
  );
  return validateWorkspaceConfig({ ...source, apps, sharedRoles: source.sharedRoles.map(mapRole) });
}

/** Build detached artifacts. The caller qualifies source files and selects the staged output. */
export function planCanonicalStageFiles(input: CanonicalStageFilesInput): CanonicalStageFiles {
  ensure(isRecord(input.config), "conversion-workspace-config-invalid");
  const { appStateDir, ...fields } = input.config;
  delete fields.permissions;
  ensure(
    appStateDir === undefined || appStateDir === "games",
    "conversion-app-state-directory-unsupported",
  );
  const source = validateWorkspaceConfig(structuredClone(fields));
  const config = canonicalConfig(source);
  const converted = validateRegistry(config, canonicalRegistry(input.registry));
  ensure(
    Number.isSafeInteger(converted.revision) && converted.revision < Number.MAX_SAFE_INTEGER,
    "conversion-registry-revision-overflow",
  );
  const registry = validateRegistry(config, { ...converted, revision: converted.revision + 1 });

  const registered = new Set(Object.keys(input.registry.roles));
  const route = validateRoleRoute(
    config,
    convertReviewRoute(
      source,
      registered,
      input.host,
      input.route,
      registered.has(FORMER_ROLE) ? FORMER_ROLE : undefined,
    ),
  );

  const receipts = new Map<string, ReadonlyMap<number, CanonicalReviewReceipt>>();
  const apps = new Set([...input.formerReceipts.keys(), ...input.currentReceipts.keys()]);
  for (const appId of apps) {
    ensure(Object.hasOwn(config.apps, appId), "conversion-review-receipt-app-unconfigured");
    const merged = mergeReviewReceipts(
      appId,
      input.formerReceipts.get(appId) ?? new Map(),
      input.currentReceipts.get(appId) ?? new Map(),
      input.verifiedEvents,
    );
    if (merged.size > 0) {
      receipts.set(appId, merged);
    }
  }
  return { config, receipts, registry, route };
}
