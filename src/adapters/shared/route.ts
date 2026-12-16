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

export type DirectRoleRoute = RouteScope & { readonly schema: 3; readonly recipient: string };

/** Detached legacy evidence may describe a route before its recipient was materialised. */
export type RoleRoute = DirectRoleRoute | (RouteScope & { readonly schema: 2 });

export class RouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteError";
  }
}

const DIRECT_KEYS = "host,recipient,schema,state,targets";

/** Validate a route against the workspace or standalone project configuration. */
export function validateRoleRoute(
  config: GameCoordinatorConfig,
  value: unknown,
  mode: Layout["mode"] = "app",
  projectId?: string,
  mapRole?: MapRole,
): DirectRoleRoute {
  if (!isRecord(value)) {
    throw new RouteError("invalid review route schema");
  }
  const keys = Object.keys(value).sort().join(",");
  if (
    value.schema !== 3 ||
    keys !== DIRECT_KEYS ||
    typeof value.recipient !== "string" ||
    (value.state !== "active" && value.state !== "held") ||
    typeof value.host !== "string" ||
    !(mode === "standalone" ? value.host === projectId : Object.hasOwn(config.apps, value.host)) ||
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
  return {
    host: value.host,
    recipient: value.recipient,
    schema: 3,
    state: value.state,
    targets: names,
  };
}

/** Read the workspace review route and validate it against the loaded configuration. */
export function readRoleRoute(layout: Layout, mapRole?: MapRole): DirectRoleRoute | null {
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
export function routeRecipient(layout: Layout, route: DirectRoleRoute, mapRole?: MapRole): string {
  const recipient = eligibleRecipient(
    layout,
    route.host,
    route.recipient,
    layout.mode !== "standalone",
    mapRole,
  );
  if (route.state === "active" && route.targets.includes(recipient)) {
    throw new RouteError(`active route targets must not include the recipient ${recipient}`);
  }
  return recipient;
}
