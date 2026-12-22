// Crews and their sessions in the registry. A session's name is its crew's base, else the lowest
// free `BASE-N` from 2; the base is the app ID for an app with one crew and `SHORT-CREW` for an app
// with several. The lead is the crew's longest-joined session: its first in the registry.
import { splitCrewKey } from "../core/address.ts";
import type { WorkspaceConfig } from "../core/configuration/config.ts";
import {
  type Harness,
  LINEAGE_DEPTH,
  type Registry,
  type RegistryDraft,
  type SessionRecord,
} from "./schema.ts";

/** The crew's sessions in joining order; the first is the lead. */
export function crewSessions(registry: Registry, crew: string): SessionRecord[] {
  return registry.sessions.filter((session) => session.crew === crew);
}

/** The crew's lead, or undefined for a crew without sessions. */
export function crewLead(registry: Registry, crew: string): SessionRecord | undefined {
  return registry.sessions.find((session) => session.crew === crew);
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
 * Move the session `name` of `draft` to `conversation`. With `lineage`, its `field` lists the
 * conversations it moved from, oldest first: the non-empty `from` after the earlier ones, keeping
 * the newest LINEAGE_DEPTH. The new conversation is never listed.
 */
export function moveSession(
  draft: RegistryDraft,
  name: string,
  conversation: string,
  lineage?: { readonly field: "clearedFrom" | "codexResetFrom"; readonly from: readonly string[] },
): void {
  const session = draft.sessions.find((each) => each.name === name)!;
  session.conversation = conversation;
  if (lineage === undefined) {
    return;
  }
  const { field, from } = lineage;
  const earlier = (session[field] ?? []).filter((id) => !from.includes(id) && id !== conversation);
  session[field] = [...earlier, ...from].slice(-LINEAGE_DEPTH);
}
