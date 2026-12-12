// Review routes name roles. Each send resolves their current harness through the registry.
import { existsSync } from "node:fs";

import { loadReportsConfig } from "../../core/configuration/delivery.ts";
import {
  appLayout,
  appRoleKeys,
  type GameCoordinatorConfig,
  type Layout,
  roleKeys,
} from "../../core/configuration/layout.ts";
import { isRecord } from "../../core/encoding/pyjson.ts";
import { readJson } from "../../core/files/durable.ts";

type MapRole = (name: string) => string;

interface RouteScope {
  readonly state: "active" | "held";
  /** The app or standalone project whose slot is reviewed. */
  readonly host: string;
  readonly targets: readonly string[];
}

export type RoleRoute = RouteScope &
  ({ readonly schema: 2 } | { readonly schema: 3; readonly recipient: string });

export class RouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteError";
  }
}

const LEGACY_KEYS = "host,schema,state,targets";
const DIRECT_KEYS = "host,recipient,schema,state,targets";

/** The edit a schema 1 route needs. */
export const ROUTE_SCHEMA_1 =
  'review route schema 1 is not supported: remove "monitor" and set "schema" to 2; ' +
  "scheduled reviews go to the host app's reports.recipient";

/** Validate a route against the workspace or standalone project configuration. */
export function validateRoleRoute(
  config: GameCoordinatorConfig,
  value: unknown,
  mode: Layout["mode"] = "legacy",
  projectId?: string,
  mapRole?: MapRole,
): RoleRoute {
  if (isRecord(value) && (value.schema === 1 || Object.hasOwn(value, "monitor"))) {
    throw new RouteError(ROUTE_SCHEMA_1);
  }
  if (!isRecord(value)) {
    throw new RouteError("invalid review route schema");
  }
  const keys = Object.keys(value).sort().join(",");
  const legacy = value.schema === 2 && keys === LEGACY_KEYS && mode !== "standalone";
  const recipient =
    value.schema === 3 && keys === DIRECT_KEYS && typeof value.recipient === "string"
      ? value.recipient
      : undefined;
  if (
    (!legacy && recipient === undefined) ||
    (value.state !== "active" && value.state !== "held") ||
    typeof value.host !== "string" ||
    !(mode === "standalone"
      ? value.host === projectId
      : Object.hasOwn(config.apps ?? config.games, value.host)) ||
    !Array.isArray(value.targets)
  ) {
    throw new RouteError("invalid review route schema");
  }
  const roles = new Set(roleKeys(config).map((role) => mapRole?.(role) ?? role));
  const targets = (value.targets as unknown[]).map((target) =>
    typeof target === "string" ? (mapRole?.(target) ?? target) : target,
  );
  if (targets.some((target) => typeof target !== "string" || !roles.has(target))) {
    throw new RouteError("every route target must be a configured workspace role");
  }
  const names = targets as string[];
  if (new Set(names).size !== names.length) {
    throw new RouteError("route targets must be distinct");
  }
  if (legacy && mode === "legacy" && value.state === "active" && names.length === 0) {
    throw new RouteError("an active route needs at least one target");
  }
  const scope = { host: value.host, state: value.state, targets: names } as const;
  return recipient === undefined ? { ...scope, schema: 2 } : { ...scope, recipient, schema: 3 };
}

/** Read the workspace review route and validate it against the loaded configuration. */
export function readRoleRoute(layout: Layout, mapRole?: MapRole): RoleRoute | null {
  if (!existsSync(layout.routeFile)) {
    return null;
  }
  let value: unknown;
  try {
    value = readJson(layout.routeFile);
  } catch {
    throw new RouteError("review route is unreadable");
  }
  return validateRoleRoute(layout.config, value, layout.mode, layout.project?.project.id, mapRole);
}

/** A configured app's scheduled-review recipient. */
export function configuredReviewRecipient(
  layout: Layout,
  appId: string,
  mapRole?: MapRole,
): string {
  let recipient: string;
  try {
    recipient = loadReportsConfig(appLayout(layout, appId).configFile).reports.recipient;
  } catch {
    throw new RouteError(`the route host ${appId} has no readable reports.recipient`);
  }
  return eligibleRecipient(layout, appId, recipient, layout.mode === "app", mapRole);
}

function eligibleRecipient(
  layout: Layout,
  appId: string,
  recipient: string,
  appScoped: boolean,
  mapRole?: MapRole,
): string {
  const roles = appScoped
    ? [...appRoleKeys(layout.config, appId), ...layout.config.sharedRoles]
    : roleKeys(layout.config);
  const stored = mapRole?.(recipient) ?? recipient;
  if (!roles.some((role) => (mapRole?.(role) ?? role) === stored)) {
    const scope = appScoped ? `app ${appId} or sharedRoles` : "the workspace configuration";
    throw new RouteError(`the route recipient ${recipient} is not a role in ${scope}`);
  }
  return stored;
}

/** The host's eligible recipient, which an active route excludes from its additional targets. */
export function routeRecipient(layout: Layout, route: RoleRoute, mapRole?: MapRole): string {
  const recipient =
    route.schema === 3
      ? eligibleRecipient(
          layout,
          route.host,
          route.recipient,
          layout.mode !== "standalone",
          mapRole,
        )
      : configuredReviewRecipient(layout, route.host, mapRole);
  if (route.state === "active" && route.targets.includes(recipient)) {
    throw new RouteError(`active route targets must not include the recipient ${recipient}`);
  }
  return recipient;
}
