// Crews and their sessions in the registry. A session's name is its crew's base, else the lowest
// free `BASE-N` from 2; the base is the app ID for an app with one crew and `SHORT-CREW` for an app
// with several. The lead is the crew's first session in the registry: the first to join, unless
// `crew transfer` chose another.
import { splitCrewKey } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";
import {
  type Harness,
  LINEAGE_DEPTH,
  type Registry,
  type RegistryDraft,
  type SessionRecord,
} from "./schema.ts";

/** The crew's sessions in registry order; the first is the lead. */
export function crewSessions(registry: Registry, crew: string): SessionRecord[] {
  return registry.sessions.filter((session) => session.crew === crew);
}

/** The crew's lead, or undefined for a crew without sessions. */
export function crewLead(registry: Registry, crew: string): SessionRecord | undefined {
  return registry.sessions.find((session) => session.crew === crew);
}

/** Make the session `name` its crew's lead: move it before the crew's other sessions. */
export function makeLead(draft: RegistryDraft, name: string): void {
  const lead = draft.sessions.find((session) => session.name === name)!;
  const others = draft.sessions.filter((session) => session !== lead);
  const first = others.findIndex(({ crew }) => crew === lead.crew);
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

/** The crew's session on `harness`: a crew has at most one per harness. */
export function sessionOnHarness<T extends Registry | RegistryDraft>(
  registry: T,
  crew: string,
  harness: Harness,
): T["sessions"][number] | undefined {
  return registry.sessions.find((session) => session.crew === crew && session.harness === harness);
}

/** The base of a crew's session names. */
export function sessionBase(config: Pick<WorkspaceConfig, "apps">, key: string): string {
  const { app, crew } = splitCrewKey(key);
  return crew === null ? app : `${config.apps[app]?.short ?? app}-${crew}`;
}

/** The name of the crew's next session: its base, else the lowest free `BASE-N` from 2. */
export function nextSessionName(
  registry: Registry,
  config: Pick<WorkspaceConfig, "apps">,
  crew: string,
): string {
  const base = sessionBase(config, crew);
  const taken = new Set(registry.sessions.map(({ name }) => name));
  if (!taken.has(base)) {
    return base;
  }
  let n = 2;
  while (taken.has(`${base}-${n}`)) {
    n++;
  }
  return `${base}-${n}`;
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
