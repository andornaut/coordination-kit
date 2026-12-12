// The successor journal is the sole mutable authority. The selector remains the replay base.
import { isDeepStrictEqual as equal } from "node:util";

import type { Layout } from "../core/configuration/layout.ts";
import { resolveConversation, resolveHarness } from "../registry/resolve.ts";
import type { Registry } from "../registry/schema.ts";
import { applyHarnessSelection, type HarnessSelection } from "../registry/selection.ts";
import { reviseRegistry } from "../registry/store.ts";
import type { Store } from "./db.ts";
import { digest } from "./files/compaction/generationSource.ts";
import { identityLookup } from "./roleIdentity.ts";
import { openHandoffsFor } from "./sessions/handoffs.ts";
import { resolveCaller } from "./sessions/identity.ts";
import { ensure, type StoredEvent } from "./types.ts";

const KIND = "registry.harness-selected";

// An explicit selector has no harness discriminator. Reusing a source ID on the
// target would let that source pass the participant fence after a switch.
export function selectedCaller(registry: Registry, nativeId: string) {
  const actor = resolveCaller(registry, {}, { nativeId });
  const matches = Object.values(registry.roles)
    .flatMap((role) => Object.values(role.conversations))
    .filter((id) => id === nativeId);
  ensure(matches.length === 1, "caller-ambiguous");
  return actor;
}

export function selectedRegistry(
  layout: Layout,
  initial: Registry,
  source: string,
  target: string,
  selectorSha256: string,
  openSha256?: string,
) {
  const lookup = (registry: Registry) => identityLookup(layout, registry, source, target);
  let current = initial;
  let identity = lookup(current);
  let opened = false;
  let writing = false;
  const selectedAt = new Map<string, number>();

  function change(
    at: string,
    revision: number,
    harness: HarnessSelection["harness"],
    roles: string[],
  ) {
    ensure(openSha256 && Number.isSafeInteger(revision + 1), "cutover-registry-admission");
    const next = reviseRegistry(
      () => new Date(at),
      layout,
      current,
      revision,
      (draft) => applyHarnessSelection(layout, draft, { harness, roles }),
    );
    for (const role of roles) {
      const nativeId = resolveConversation(next, role);
      ensure(nativeId && selectedCaller(next, nativeId).role === role, "cutover-registry-binding");
    }
    const event = {
      actor: { nativeId: null, role: null },
      at,
      key: `${KIND}:${next.revision}`,
      kind: KIND,
      payload: {
        harness,
        openSha256,
        previousSha256: digest(current),
        registrySha256: digest(next),
        revision: next.revision,
        roles,
        schema: 1,
        selectorSha256,
      },
    };
    const nextIdentity = lookup(next);
    function install(seq: number) {
      for (const role of roles) {
        if (resolveHarness(current, role) !== resolveHarness(next, role)) {
          selectedAt.set(role, seq);
        }
      }
      current = next;
      identity = nextIdentity;
    }
    return { event, install };
  }

  return {
    check(events: readonly StoredEvent[], commit: boolean) {
      if (opened && events.some((event) => event.kind === KIND)) {
        ensure(commit && writing && events.length === 1, "cutover-registry-changed");
      }
    },
    get identity() {
      return identity;
    },
    get registry() {
      return current;
    },
    replay(store: Store, afterSeq: number) {
      for (const event of store.events({ afterSeq, kinds: [KIND] })) {
        const { harness, roles } = event.payload;
        ensure(
          (harness === "claude" || harness === "codex" || harness === "default") &&
            Array.isArray(roles) &&
            roles.every((role): role is string => typeof role === "string") &&
            equal(roles, [...new Set(roles)].sort()),
          "cutover-registry-event",
        );
        const update = change(event.at, current.revision, harness, roles);
        ensure(
          equal(update.event.payload, event.payload) &&
            equal(update.event.actor, event.actor) &&
            update.event.key === event.key,
          "cutover-registry-event",
        );
        update.install(event.seq);
      }
      opened = true;
    },
    selectHarness(store: Store, revision: number, selection: HarnessSelection) {
      const { harness, ...scope } = selection;
      const roles = [...identity.select(scope)];
      writing = true;
      try {
        const { install, seq } = store.transaction(() => {
          for (const role of roles) {
            for (const handoff of openHandoffsFor(store, role)) {
              ensure(
                handoff.state === "sent" &&
                  handoff.to === (harness === "default" ? current.harness : harness),
                "handoff-not-sent",
              );
            }
          }
          const update = change(store.now(), revision, harness, roles);
          const result = store.append(update.event);
          ensure(!result.duplicate, "cutover-registry-event");
          return { install: update.install, seq: result.event.seq };
        });
        install(seq);
        return structuredClone(current);
      } finally {
        writing = false;
      }
    },
    selectedAt(role: string) {
      return selectedAt.get(role);
    },
    get writing() {
      return writing;
    },
  };
}
