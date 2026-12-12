// A detached lookup snapshot. Only recoverRoleIdentity can return it to consumers.
import type { Layout } from "../core/configuration/layout.ts";
import { resolveConversation, resolveHarness, resolveRole } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { resolveSelectedRoles, type RoleSelection } from "../registry/selection.ts";
import { DELIVERY_KIT_ROLE, NATIVE_ID_VARIABLES, resolveCaller } from "./sessions/identity.ts";
import { ensure } from "./types.ts";

export interface RestoredRoleIdentity {
  readonly schema: 1;
  readonly consumer: "restored-audit";
  readonly canApply: false;
  readonly registryRevision: number;
  readonly mappingSha256: string;
  readonly storedRole: (publicName: string) => string;
  readonly publicName: (storedRole: string) => string;
  readonly select: (selection: RoleSelection) => readonly string[];
  readonly caller: (env: NodeJS.ProcessEnv) => { storedRole: string; publicName: string };
}

export function identityLookup(layout: Layout, registry: Registry, source: string, target: string) {
  ensure(![source, target].includes(DELIVERY_KIT_ROLE), "mapping-reserved-role");
  const storedRole = (name: string) => {
    ensure(name !== source, "mapping-retired-name");
    return resolveRole(registry, name === target ? source : name);
  };
  const publicName = (key: string) => (resolveRole(registry, key) === source ? target : key);
  const select = (scope: RoleSelection) =>
    resolveSelectedRoles(layout, registry, {
      ...scope,
      ...(scope.roles === undefined ? {} : { roles: scope.roles.map(storedRole) }),
    });
  const caller = (env: NodeJS.ProcessEnv) => {
    const actor = resolveCaller(registry, env);
    return { publicName: publicName(actor.role), storedRole: actor.role };
  };
  // Exercise the same harness-specific native binding and explicit scope as commands.
  const id = resolveConversation(registry, source);
  ensure(id !== null, "mapping-unbound");
  const actor = caller({ [NATIVE_ID_VARIABLES[resolveHarness(registry, source)]]: id });
  const keys = select({ roles: [target] });
  ensure(
    actor.publicName === target &&
      actor.storedRole === source &&
      keys.length === 1 &&
      keys[0] === source,
    "mapping-roundtrip",
  );
  return { caller, publicName, select, storedRole };
}
