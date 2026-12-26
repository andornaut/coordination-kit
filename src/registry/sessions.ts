// Roles and their sessions in the registry. A session's name is its role's base, else
// `BASE-HARNESS` when another session has that; the base is the project ID for a project with one
// role and `SHORT-ROLE` for a project with several. The lead is the role's first session in the
// registry: the first to join, unless `project transfer` chose another.
import { splitAddress } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";
import {
  type Harness,
  LINEAGE_DEPTH,
  type Registry,
  type RegistryDraft,
  type SessionRecord,
} from "./schema.ts";

/** The role's sessions in registry order; the first is the lead. */
export function sessionsAt(registry: Registry, address: string): SessionRecord[] {
  return registry.sessions.filter((session) => session.address === address);
}

/** The role's lead, or undefined for a role without sessions. */
export function leadAt(registry: Registry, address: string): SessionRecord | undefined {
  return registry.sessions.find((session) => session.address === address);
}

/** Make the session `name` its role's lead: move it before the role's other sessions. */
export function makeLead(draft: RegistryDraft, name: string): void {
  const lead = draft.sessions.find((session) => session.name === name)!;
  const others = draft.sessions.filter((session) => session !== lead);
  const first = others.findIndex(({ address }) => address === lead.address);
  others.splice(first === -1 ? others.length : first, 0, lead);
  draft.sessions = others;
}

export function sessionNamed(registry: Registry, name: string): SessionRecord | undefined {
  return registry.sessions.find((session) => session.name === name);
}

/** The session whose current conversation on `harness` is `conversation`. */
export function sessionWithConversation(
  registry: Registry,
  harness: Harness,
  conversation: string,
): SessionRecord | undefined {
  return registry.sessions.find(
    (session) => session.harness === harness && session.conversation === conversation,
  );
}

/** The role's session on `harness`: a role has at most one per harness. */
export function sessionOnHarness<T extends Registry | RegistryDraft>(
  registry: T,
  address: string,
  harness: Harness,
): T["sessions"][number] | undefined {
  return registry.sessions.find(
    (session) => session.address === address && session.harness === harness,
  );
}

/** The base of a role's session names. */
export function sessionBase(config: Pick<WorkspaceConfig, "projects">, key: string): string {
  const { project, role } = splitAddress(key);
  return role === null ? project : `${config.projects[project]?.short ?? project}-${role}`;
}

/**
 * The name of the role's session on `harness`: its base, else `BASE-HARNESS` when that is taken.
 */
export function nextSessionName(
  registry: Registry,
  config: Pick<WorkspaceConfig, "projects">,
  address: string,
  harness: Harness,
): string {
  const base = sessionBase(config, address);
  return sessionNamed(registry, base) === undefined ? base : `${base}-${harness}`;
}

/**
 * Move the session `name` of `draft` to `conversation`. Its lineage `field` lists the
 * conversations it moved from, oldest first: the non-empty `from` after the earlier ones, keeping
 * the newest LINEAGE_DEPTH. The new conversation is never listed.
 */
export function moveSession(
  draft: RegistryDraft,
  name: string,
  conversation: string,
  lineage: { readonly field: "clearedFrom" | "codexResetFrom"; readonly from: readonly string[] },
): void {
  const session = draft.sessions.find((each) => each.name === name)!;
  session.conversation = conversation;
  const { field, from } = lineage;
  const earlier = (session[field] ?? []).filter((id) => !from.includes(id) && id !== conversation);
  session[field] = [...earlier, ...from].slice(-LINEAGE_DEPTH);
}
