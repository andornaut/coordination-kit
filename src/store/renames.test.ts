import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../core/testFixtures.ts";
import { Store } from "./db.ts";
import { RENAME_KIND } from "./recorded.ts";
import {
  formerRole,
  NameHistory,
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
  return history.current()!;
}

const renames = recorded(
  { from: "game-coordinator", kind: "project", to: "games-workspace" },
  {
    from: "dogs/tech",
    kind: "role",
    sessions: [
      { from: "dog-tech", to: "dog-eng" },
      { from: "dog-tech-2", to: "dog-eng-2" },
    ],
    to: "dogs/eng",
  },
);

function event(kind: string, key: string, payload: StoredEvent["payload"], address = "dogs/tech") {
  return {
    actor: { conversation: null, address },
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
  it("maps role, project and work fields and keeps text and harnesses", () => {
    const sent = renameEvent(
      renames,
      event("msg.sent", "msg.sent:m-1", {
        body: "game-coordinator: dogs/tech",
        from: "dogs/tech",
        links: [{ kind: "work", ref: "game-coordinator:gc-0001" }],
        to: "game-coordinator",
      }),
    );
    expect(sent.actor.address).toBe("dogs/eng");
    expect(sent.payload).toEqual({
      body: "game-coordinator: dogs/tech",
      from: "dogs/eng",
      links: [{ kind: "work", ref: "games-workspace:gc-0001" }],
      to: "games-workspace",
    });
    const answer = renameEvent(
      renames,
      event("question.answered", "k2", { by: "user", address: "game-coordinator" }),
    );
    expect(answer.payload).toEqual({ by: "user", address: "games-workspace" });
    const toSession = { session: "dog-tech-2", to: "dogs/tech" };
    expect(renameEvent(renames, event("msg.sent", "m-3", toSession)).payload).toEqual({
      session: "dog-eng-2",
      to: "dogs/eng",
    });
    expect(
      renameEvent(renames, event("session.left", "k3", { lead: "dog-tech-2", session: "dog-tech" }))
        .payload,
    ).toEqual({ lead: "dog-eng-2", session: "dog-eng" });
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
    const plain = event("msg.sent", "msg.sent:m-2", { from: "dogs/art", to: "kit" }, "dogs/art");
    expect(renameEvent(renames, plain)).toBe(plain);
  });

  it("maps a role of a renamed project", () => {
    const projectRenames = recorded({ from: "dogs", kind: "project", to: "hounds" });
    expect(projectRenames.address("dogs/art")).toBe("hounds/art");
    expect(projectRenames.project("dogs")).toBe("hounds");
    expect(projectRenames.project("dogs/art")).toBe("dogs/art");
  });
});

describe("recorded renames", () => {
  const actor = { conversation: null, address: "coordination-kit/operator" };
  // Events of holds, which an older release recorded: read under renames, they project nothing.
  const hold = (id: string, address: string) => ({
    actor,
    key: `hold.set:${id}`,
    kind: "hold.set",
    payload: { id, reason: "Paused", address, scope: `role:${address}` },
  });
  const renamed = (from: string, to: string) => ({
    actor,
    key: renameEventKey({ from, kind: "project", to }),
    kind: RENAME_KIND,
    payload: { from, kind: "project", to },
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
      expect(store.event("hold.set:h-1")?.payload.address).toBe("birds/tech");
      expect(store.event("hold.set:h-2")?.payload.address).toBe("dogs/tech");
      expect(store.renames()?.address("dogs/art")).toBe("birds/art");
    } finally {
      store.close();
    }
    const reopened = open();
    try {
      expect(reopened.event("hold.set:h-1")?.payload.address).toBe("birds/tech");
      expect(reopened.event("hold.set:h-2")?.payload.address).toBe("dogs/tech");
      expect(reopened.renameSteps()).toEqual([
        { from: "dogs", kind: "project", to: "cats" },
        { from: "cats", kind: "project", to: "birds" },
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
      writer.append({
        actor,
        key: "question.opened:q-1",
        kind: "question.opened",
        payload: { address: "dogs/tech", id: "q-1", session: null, title: "Ship it?" },
      });
      reader.refresh();
      expect(reader.index.get("questions", ["q-1"])).toMatchObject({ address: "dogs/tech" });
      writer.append(renamed("dogs", "cats"));
      reader.refresh();
      expect(reader.index.get("questions", ["q-1"])).toMatchObject({ address: "cats/tech" });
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
          expect(store.event("hold.set:h-1")?.payload.address).toBe("cats/tech");
          throw new Error("stop");
        }),
      ).toThrow("stop");
      expect(store.event("hold.set:h-1")?.payload.address).toBe("dogs/tech");
      expect(store.renameSteps()).toEqual([]);
      expect(store.events().map(({ seq }) => seq)).toEqual([1]);
      expect(store.eventAt(1)?.payload.address).toBe("dogs/tech");
    } finally {
      store.close();
    }
  });
});

describe("NameHistory.current", () => {
  it("keeps a name in use that an earlier rename took away", () => {
    // role add, role remove PROJECT/main: `dogs` is now the former dogs/tech.
    const names = recorded(
      { from: "dogs", kind: "role", to: "dogs/main" },
      { from: "dogs/tech", kind: "role", to: "dogs" },
    );
    expect(["dogs", "dogs/tech", "dogs/main"].map((name) => names.address(name))).toEqual([
      "dogs",
      "dogs",
      "dogs/main",
    ]);
  });
});

it("names the former role of a project's only role, under the project's current ID", () => {
  const removed: RenameStep = { from: "dogs/tech", kind: "role", to: "dogs" };
  const project: RenameStep = { from: "dogs", kind: "project", to: "birds" };
  expect(formerRole([], "dogs")).toBeUndefined();
  expect(formerRole([removed], "dogs")).toBe("dogs/tech");
  expect(formerRole([removed, project], "birds")).toBe("birds/tech");
  expect(
    formerRole([removed, { from: "dogs", kind: "role", to: "dogs/tech" }], "dogs"),
  ).toBeUndefined();
});
