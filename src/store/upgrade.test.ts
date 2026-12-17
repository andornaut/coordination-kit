import { describe, expect, it } from "vitest";

import type { Layout } from "../core/configuration/layout.ts";
import { clockAt, TEST_CLOCK } from "../core/testFixtures.ts";
import { storedTask } from "../work/tasks.ts";
import { MEMORY, Store } from "./db.ts";
import type { FileProjection } from "./fileProjection.ts";
import { proposeProjectTask } from "./projects/tasks.ts";
import type { Renames } from "./renames.ts";
import type { StoredEvent } from "./types.ts";
import { legacyProposalApp, predatesUpgrade, upgradePayload } from "./upgrade.ts";

const OWNER = { nativeId: "00000000-0000-4000-8000-000000000001", role: "maintainer" };
const BEFORE = "2026-11-25T11:00:00.000Z";

/** A store over an in-memory journal holding `prior`, as a layout opens it. */
function journal(
  prior: readonly StoredEvent[],
  options: { readonly app?: string | null; readonly renames?: Renames; readonly at?: string } = {},
) {
  const committed = [...prior];
  const files: FileProjection = {
    journal: {
      events: (after = 0) => committed.filter(({ seq }) => seq > after),
      withWriter: (run) =>
        run({
          commit: (events) => {
            committed.push(...events);
          },
          events: (after = 0) => committed.filter(({ seq }) => seq > after),
        }),
    },
    records: () => [],
    ...(options.renames === undefined ? {} : { renames: options.renames }),
    upgrade: upgradePayload(options.app === undefined ? "product" : options.app),
  };
  const store = Store.openFileProjection(
    options.at === undefined ? TEST_CLOCK : clockAt(options.at),
    MEMORY,
    files,
  );
  return { committed, store };
}

/** Events an earlier release wrote: a proposal without an app. */
function legacyEvents(): StoredEvent[] {
  const store = Store.open(clockAt(BEFORE), MEMORY);
  try {
    proposeProjectTask(store, OWNER, {
      id: "legacy",
      owner: OWNER.role,
      scope: "Recorded before apps",
      title: "Legacy",
    });
    return store.events();
  } finally {
    store.close();
  }
}

function layout(apps: Record<string, string>): Pick<Layout, "config"> {
  return {
    config: {
      apps: Object.fromEntries(Object.entries(apps).map(([id, path]) => [id, { path }])),
    },
  } as never;
}

describe("upgrade marker", () => {
  it("is recorded once, ahead of the first write, and never alone", () => {
    const { committed, store } = journal(legacyEvents());
    try {
      expect(predatesUpgrade(store, "2099-01-01T00:00:00.000Z")).toBe(true);
      store.transaction(() => undefined);
      expect(committed).toHaveLength(1);
      expect(store.head().seq).toBe(1);
      proposeProjectTask(store, OWNER, {
        app: "product",
        id: "current",
        owner: OWNER.role,
        scope: "Recorded with its app",
        title: "Current",
      });
      expect(committed.map(({ actor, kind, payload }) => [kind, actor.role, payload.app])).toEqual([
        ["project-task.proposed", "maintainer", undefined],
        ["store.upgraded", "coordination-kit/watchdog", "product"],
        ["project-task.proposed", "maintainer", "product"],
      ]);
      store.transaction(() =>
        proposeProjectTask(store, OWNER, {
          app: "product",
          id: "current",
          owner: OWNER.role,
          scope: "Recorded with its app",
          title: "Current",
        }),
      );
      expect(committed).toHaveLength(3);
      expect(predatesUpgrade(store, BEFORE)).toBe(true);
      expect(predatesUpgrade(store, "2026-11-25T12:00:00.000Z")).toBe(false);
    } finally {
      store.close();
    }
  });

  it("leaves no history in a store Coordination Kit 20 created", () => {
    const { committed, store } = journal([]);
    try {
      expect(predatesUpgrade(store, BEFORE)).toBe(false);
      proposeProjectTask(store, OWNER, {
        app: "product",
        id: "current",
        owner: OWNER.role,
        scope: "Recorded with its app",
        title: "Current",
      });
      expect(committed[0]).toMatchObject({ kind: "store.upgraded", seq: 1 });
      expect(predatesUpgrade(store, BEFORE)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("binds a proposal without an app to the root app the marker recorded, on every replay", () => {
    const multiple = layout({ other: "../other", product: "." });
    const item = (app: string) => ({ app: { id: app } as never, id: "legacy" });
    const before = journal(legacyEvents());
    try {
      // Without a marker, the current root app, even beside other apps.
      expect(legacyProposalApp(before.store, "product")).toBe("product");
      expect(
        storedTask({ layout: multiple as Layout }, before.store, item("product")),
      ).toMatchObject({ id: "legacy" });
      before.store.transaction(() =>
        before.store.append({ actor: OWNER, key: "test.write:1", kind: "test.write", payload: {} }),
      );
    } finally {
      before.store.close();
    }
    const recorded = before.committed;
    // A later configuration moves the root; the recorded binding holds and reads renamed.
    const moved = layout({ other: ".", renamed: "../renamed" });
    const renames: Renames = {
      app: (name) => (name === "product" ? "renamed" : name),
      role: (name) => name,
    };
    const replayed = journal(recorded, { app: "other", renames });
    try {
      expect(legacyProposalApp(replayed.store, "other")).toBe("renamed");
      expect(
        storedTask({ layout: moved as Layout }, replayed.store, item("renamed")),
      ).toMatchObject({
        id: "legacy",
      });
      expect(storedTask({ layout: moved as Layout }, replayed.store, item("other"))).toBeNull();
    } finally {
      replayed.store.close();
    }
    const unrooted = journal(legacyEvents(), { app: null });
    try {
      unrooted.store.transaction(() =>
        unrooted.store.append({
          actor: OWNER,
          key: "test.write:1",
          kind: "test.write",
          payload: {},
        }),
      );
      expect(legacyProposalApp(unrooted.store, "product")).toBeNull();
    } finally {
      unrooted.store.close();
    }
  });
});
