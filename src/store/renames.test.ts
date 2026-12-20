import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../core/testFixtures.ts";
import { Store } from "./db.ts";
import {
  NameHistory,
  RENAME_KIND,
  renameEvent,
  renameEventKey,
  type RenameStep,
} from "./renames.ts";
import type { StoredEvent } from "./types.ts";

/** The renames events recorded before `steps` read under. */
function recorded(...steps: RenameStep[]) {
  const history = new NameHistory();
  for (const [offset, step] of steps.entries()) {
    history.add(100 + offset, step);
  }
  return history.at(0)!;
}

const renames = recorded(
  { from: "game-coordinator", kind: "app", to: "games-workspace" },
  { from: "dogs/tech", kind: "role", to: "dogs/eng" },
);

function event(kind: string, key: string, payload: StoredEvent["payload"], role = "dogs/tech") {
  return {
    actor: { nativeId: null, role },
    at: "2026-12-01T00:00:00.000Z",
    hash: "h",
    key,
    kind,
    payload,
    prevHash: "p",
    seq: 1,
  } satisfies StoredEvent;
}

describe("renameEvent", () => {
  it("maps role, app and work fields and keeps text and harnesses", () => {
    const sent = renameEvent(
      renames,
      event("msg.sent", "msg.sent:m-1", {
        body: "game-coordinator: dogs/tech",
        from: "dogs/tech",
        links: [{ kind: "work", ref: "game-coordinator:gc-0001" }],
        to: "game-coordinator",
      }),
    );
    expect(sent.actor.role).toBe("dogs/eng");
    expect(sent.payload).toEqual({
      body: "game-coordinator: dogs/tech",
      from: "dogs/eng",
      links: [{ kind: "work", ref: "games-workspace:gc-0001" }],
      to: "games-workspace",
    });
    const handoff = renameEvent(
      renames,
      event("handoff.opened", "handoff.opened:h-1", {
        from: "claude",
        roles: [{ from: "claude", role: "dogs/tech" }],
        to: "codex",
      }),
    );
    expect(handoff.payload).toEqual({
      from: "claude",
      roles: [{ from: "claude", role: "dogs/eng" }],
      to: "codex",
    });
    const hold = renameEvent(
      renames,
      event("hold.set", "hold.set:x", { role: "dogs/art", scope: "work:game-coordinator:gc-1" }),
    );
    expect(hold.payload.scope).toBe("work:games-workspace:gc-1");
    expect(
      renameEvent(renames, event("hold.policy-set", "k", { scope: "role:dogs/tech" })).payload,
    ).toEqual({ scope: "role:dogs/eng" });
    const answer = renameEvent(
      renames,
      event("question.answered", "k2", { by: "user", role: "game-coordinator" }),
    );
    expect(answer.payload).toEqual({ by: "user", role: "games-workspace" });
  });

  it("maps names inside event keys and leaves unchanged events as they are", () => {
    const started = renameEvent(
      renames,
      event("work.started", "work.started:game-coordinator:gc-0001", {
        id: "gc-0001",
        owner: "game-coordinator",
        parent: { id: "gc-0000", repository: "game-coordinator" },
        repository: "game-coordinator",
      }),
    );
    expect(started.key).toBe("work.started:games-workspace:gc-0001");
    expect(started.payload).toMatchObject({
      owner: "games-workspace",
      parent: { repository: "games-workspace" },
      repository: "games-workspace",
    });
    const ready = renameEvent(renames, event("handoff.ready", "handoff.ready:h-1:dogs/tech", {}));
    expect(ready.key).toBe("handoff.ready:h-1:dogs/eng");
    const target = renameEvent(
      renames,
      event(
        "handoff.target",
        `handoff.target:h-1:${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}:dogs/tech`,
        {},
      ),
    );
    expect(target.key).toBe(
      `handoff.target:h-1:${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}:dogs/eng`,
    );
    const plain = event("msg.sent", "msg.sent:m-2", { from: "dogs/art", to: "kit" }, "dogs/art");
    expect(renameEvent(renames, plain)).toBe(plain);
  });

  it("maps a role of a renamed app", () => {
    const appRenames = recorded({ from: "dogs", kind: "app", to: "hounds" });
    expect(appRenames.role("dogs/art")).toBe("hounds/art");
    expect(appRenames.app("dogs")).toBe("hounds");
    expect(appRenames.app("dogs/art")).toBe("dogs/art");
  });
});

describe("recorded renames", () => {
  const actor = { nativeId: null, role: "coordination-kit/operator" };
  const hold = (id: string, role: string) => ({
    actor,
    key: `hold.set:${id}`,
    kind: "hold.set",
    payload: { id, reason: "Paused", role, scope: `role:${role}` },
  });
  const renamed = (from: string, to: string) => ({
    actor,
    key: renameEventKey({ from, kind: "app", to }),
    kind: RENAME_KIND,
    payload: { from, kind: "app", to },
  });

  function journal() {
    const path = join(mkdtempSync(join(tmpdir(), "store-renames-")), "coordination");
    return { open: () => Store.open(TEST_CLOCK, path) };
  }

  it("reads earlier events under each later rename and later ones as recorded", () => {
    const { open } = journal();
    const store = open();
    try {
      store.append(hold("h-1", "dogs/tech"));
      store.append(renamed("dogs", "cats"));
      store.append(renamed("cats", "birds"));
      store.append(hold("h-2", "dogs/tech"));
      expect(store.index.get("holds", ["h-1"])).toMatchObject({ role: "birds/tech" });
      expect(store.index.get("holds", ["h-2"])).toMatchObject({ role: "dogs/tech" });
      expect(store.renames()?.role("dogs/art")).toBe("birds/art");
    } finally {
      store.close();
    }
    const reopened = open();
    try {
      expect(reopened.index.get("holds", ["h-1"])).toMatchObject({ role: "birds/tech" });
      expect(reopened.index.get("holds", ["h-2"])).toMatchObject({ role: "dogs/tech" });
      expect(reopened.renameSteps()).toEqual([
        { from: "dogs", kind: "app", to: "cats" },
        { from: "cats", kind: "app", to: "birds" },
      ]);
    } finally {
      reopened.close();
    }
  });

  it("rereads a long-lived view when another writer records a rename", () => {
    const { open } = journal();
    const reader = open();
    const writer = open();
    try {
      writer.append(hold("h-1", "dogs/tech"));
      reader.refresh();
      expect(reader.index.get("holds", ["h-1"])).toMatchObject({ role: "dogs/tech" });
      writer.append(renamed("dogs", "cats"));
      reader.refresh();
      expect(reader.index.get("holds", ["h-1"])).toMatchObject({ role: "cats/tech" });
    } finally {
      reader.close();
      writer.close();
    }
  });

  it("keeps the earlier views when a transaction that records a rename fails", () => {
    const { open } = journal();
    const store = open();
    try {
      store.append(hold("h-1", "dogs/tech"));
      expect(() =>
        store.transaction(() => {
          store.append(renamed("dogs", "cats"));
          expect(store.index.get("holds", ["h-1"])).toMatchObject({ role: "cats/tech" });
          throw new Error("stop");
        }),
      ).toThrow("stop");
      expect(store.index.get("holds", ["h-1"])).toMatchObject({ role: "dogs/tech" });
      expect(store.renameSteps()).toEqual([]);
      expect(store.events().map(({ seq }) => seq)).toEqual([1]);
      expect(store.eventAt(1)?.payload.role).toBe("dogs/tech");
    } finally {
      store.close();
    }
  });
});
