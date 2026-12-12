// Scoped transport selection changes no activation or ownership evidence.
import type { Clock } from "../core/clock.ts";
import { appRoleKeys, type Layout } from "../core/configuration/layout.ts";
import { checkArray, checkEnum, checkObject, checkString, Issues } from "../core/validate.ts";
import { resolveRole } from "./resolve.ts";
import { type Harness, HARNESSES, type Registry, type RegistryDraft } from "./schema.ts";
import { type UpdateOptions, updateRegistry } from "./store.ts";

export interface RoleSelection {
  readonly apps?: readonly string[];
  /** Registered role keys. */
  readonly roles?: readonly string[];
}

export interface HarnessSelection extends RoleSelection {
  readonly harness: Harness | "default";
}

/** Resolve an explicit nonempty selection without changing registry state. */
export function resolveSelectedRoles(
  layout: Layout,
  registry: Registry,
  selection: RoleSelection,
): readonly string[] {
  const issues = new Issues();
  if (checkObject(issues, "", { optional: ["apps", "roles"], required: [] }, selection)) {
    for (const key of ["apps", "roles"] as const) {
      const names = selection[key];
      if (
        names !== undefined &&
        checkArray(issues, `/${key}`, { nonEmpty: true, unique: true }, names)
      ) {
        names.forEach((name, index) => checkString(issues, `/${key}/${index}`, null, name));
      }
    }
    if (selection.apps === undefined && selection.roles === undefined) {
      issues.add("/", "select at least one app or role");
    }
  }
  issues.throwIfAny("role selection");
  const names = [...(selection.roles ?? [])];
  for (const app of selection.apps ?? []) {
    if (!Object.hasOwn(layout.config.apps, app)) {
      issues.add("/apps", `unknown app: ${app}`);
    } else {
      names.push(...appRoleKeys(layout.config, app));
    }
  }
  issues.throwIfAny("role selection");
  return [...new Set(names.map((name) => resolveRole(registry, name)))].sort();
}

/** Atomically select only named roles under the registry's revision-checked write lock. */
export function selectHarness(
  clock: Clock,
  layout: Layout,
  expectedRevision: number,
  selection: HarnessSelection,
  options: UpdateOptions = {},
): Registry {
  return updateRegistry(
    clock,
    layout,
    expectedRevision,
    (draft) => applyHarnessSelection(layout, draft, selection),
    options,
  );
}

export function applyHarnessSelection(
  layout: Layout,
  draft: RegistryDraft,
  selection: HarnessSelection,
): void {
  const issues = new Issues();
  if (checkObject(issues, "", { optional: ["apps", "roles"], required: ["harness"] }, selection)) {
    checkEnum(issues, "/harness", [...HARNESSES, "default"], selection.harness);
  }
  issues.throwIfAny("harness selection");
  const { apps, roles } = selection;
  const keys = resolveSelectedRoles(layout, draft, {
    ...(apps === undefined ? {} : { apps }),
    ...(roles === undefined ? {} : { roles }),
  });
  // Verify every selected endpoint before changing any role.
  for (const key of keys) {
    const harness = selection.harness === "default" ? draft.harness : selection.harness;
    if (draft.roles[key]?.conversations[harness] == null) {
      issues.add(`/roles/${key}/conversations/${harness}`, "selected conversation is unavailable");
    }
  }
  issues.throwIfAny("harness selection");
  for (const key of keys) {
    const role = draft.roles[key]!;
    if (selection.harness === "default") {
      delete role.harness;
    } else {
      role.harness = selection.harness;
    }
  }
}
