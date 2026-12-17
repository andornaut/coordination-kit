import type { FrontMatterValue } from "./files.ts";

/**
 * Resolve the work-file owner to a role of its app: an explicit `owner` (null unless it names one),
 * the app's only role, the role named by `design`, then the app's default role.
 */
export function workOwner(
  app: {
    readonly id: string;
    readonly roles: readonly string[];
    readonly defaultRole: string | null;
  },
  fields: Readonly<Record<string, FrontMatterValue>>,
): string | null {
  // A present owner is explicit: one that names no role of the app resolves to none.
  if (Object.hasOwn(fields, "owner")) {
    const owner = fields.owner;
    return typeof owner === "string" && app.roles.includes(owner) ? owner : null;
  }
  if (app.roles.length === 1) {
    return app.roles[0]!;
  }
  const design = typeof fields.design === "string" ? fields.design : "";
  const byDesign = `${app.id}/${design}`;
  return app.roles.includes(byDesign) ? byDesign : app.defaultRole;
}
