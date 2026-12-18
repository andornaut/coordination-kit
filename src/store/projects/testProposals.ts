// Test fixture: proposal events as Coordination Kit 20 appended them, for the read-only replay.
import type { Store } from "../db.ts";
import type { Actor, JsonObject } from "../types.ts";

/** Append the proposal event `kind` (`proposed`, `started`, `ready`, ...) of item `id`. */
export function recordProposal(
  store: Store,
  actor: Actor,
  kind: string,
  proposal: { readonly id: string; readonly owner: string },
  payload: JsonObject = {},
  keySuffix = "",
): void {
  store.append({
    actor,
    key: `project-task.${kind}:${proposal.id}${keySuffix}`,
    kind: `project-task.${kind}`,
    payload: { ...payload, id: proposal.id, owner: proposal.owner },
  });
}

/** Propose item `id`, owned by `owner` or the actor's role, recorded in `app` unless it is null. */
export function propose(
  store: Store,
  actor: Actor & { readonly role: string },
  input: {
    readonly id: string;
    readonly title?: string;
    readonly app?: string | null;
    readonly owner?: string;
    readonly dependsOn?: readonly string[];
  },
): void {
  const owner = input.owner ?? actor.role;
  recordProposal(
    store,
    actor,
    "proposed",
    { id: input.id, owner },
    {
      ...(input.app === null ? {} : { app: input.app ?? "sample" }),
      dependsOn: [...(input.dependsOn ?? [])],
      scope: "Implement the fixture",
      title: input.title ?? "Fixture",
    },
  );
}
