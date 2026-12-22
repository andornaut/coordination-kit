import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TEST_CLOCK } from "../../core/testFixtures.ts";
import { Store } from "../db.ts";
import { StoreError } from "../types.ts";
import {
  dropWork,
  type FinishInput,
  finishWork,
  readWorkRecord,
  readyWork,
  sessionWork,
  takeWork,
} from "./work.ts";

const ACTOR = { conversation: "00000000-0000-4000-8000-0000000000e1", crew: "sample-kit" };
const OWNER = "sample-kit";
const ref = (id: string) => ({ id, repository: OWNER });
const SESSION = {
  conversation: "00000000-0000-4000-8000-0000000000e1",
  harness: "claude",
  name: "sample-kit",
};
const OTHER = {
  conversation: "00000000-0000-4000-8000-0000000000e2",
  harness: "codex",
  name: "sample-kit-2",
};
const take = (id: string, session = SESSION, holder: string | null = null) => ({
  holder,
  owner: OWNER,
  parent: null,
  ref: ref(id),
  session,
});

function scratch(): string {
  return join(mkdtempSync(join(tmpdir(), "store-work-")), "coordination");
}

function code(action: () => unknown): string | null {
  try {
    action();
    return null;
  } catch (error) {
    return error instanceof StoreError ? error.code : String(error);
  }
}

describe("work finish records", () => {
  it.each<{ name: string; input: Omit<FinishInput, "owner" | "ref">; code: string }>([
    { code: "successor-missing", input: { status: "superseded" }, name: "superseded alone" },
    {
      code: "invalid-successor",
      input: { status: "cancelled", successors: ["sk-0002"] },
      name: "a cancelled finish citing a successor",
    },
    {
      code: "invalid-successor",
      input: { status: "superseded", successors: ["sk-0001"] },
      name: "an item superseding itself",
    },
    {
      code: "invalid-successor",
      input: { status: "superseded", successors: ["not an id"] },
      name: "a malformed successor",
    },
    {
      code: "invalid-finish-status",
      input: { status: "approved" as never },
      name: "an open status",
    },
  ])("refuses $name", ({ code: expected, input }) => {
    const store = Store.open(TEST_CLOCK, scratch());
    try {
      expect(
        code(() => finishWork(store, ACTOR, { ...input, owner: OWNER, ref: ref("sk-0001") })),
      ).toBe(expected);
      expect(readWorkRecord(store, ref("sk-0001"))).toBeNull();
    } finally {
      store.close();
    }
  });

  it("rebuilds finish statuses and successors from the events", () => {
    const path = scratch();
    const store = Store.open(TEST_CLOCK, path);
    for (const id of ["sk-0001", "sk-0002", "sk-0003"]) {
      takeWork(store, ACTOR, take(id));
    }
    for (const id of ["sk-0001", "sk-0002", "sk-0003"]) {
      readyWork(store, ACTOR, { ref: ref(id) });
    }
    finishWork(store, ACTOR, { owner: OWNER, ref: ref("sk-0001") });
    finishWork(store, ACTOR, {
      owner: OWNER,
      ref: ref("sk-0002"),
      status: "superseded",
      successors: ["sk-0005", "sk-0004", "sk-0005"],
    });
    finishWork(store, ACTOR, { owner: OWNER, ref: ref("sk-0003"), status: "cancelled" });
    const records = () =>
      ["sk-0001", "sk-0002", "sk-0003"].map((id) => readWorkRecord(store, ref(id)));
    const before = records();
    expect(
      before.map((record) => [record?.state, record?.finishedStatus, record?.successors]),
    ).toEqual([
      ["finished", "done", []],
      ["finished", "superseded", ["sk-0004", "sk-0005"]],
      ["finished", "cancelled", []],
    ]);
    for (const id of ["sk-0001", "sk-0002", "sk-0003"]) {
      store.index.remove("work", [OWNER, id]);
    }
    expect(store.rebuild().events).toBe(store.events().length);
    expect(records()).toEqual(before);
    store.close();
    const reopened = Store.open(TEST_CLOCK, path);
    expect(reopened.verify().events).toBe(reopened.events().length);
    expect(readWorkRecord(reopened, ref("sk-0002"))).toEqual(before[1]);
    reopened.close();
  });
});

describe("work assignment", () => {
  it("starts on the first take, moves on a take-over, a drop or a leave, and reports what was lost", () => {
    const store = Store.open(TEST_CLOCK, scratch());
    const at = (id: string) => readWorkRecord(store, ref(id))!;
    expect(takeWork(store, ACTOR, take("sk-0001")).record).toMatchObject({
      assignee: { conversation: SESSION.conversation, harness: "claude", session: SESSION.name },
      previous: [],
      state: "started",
    });
    expect(takeWork(store, ACTOR, take("sk-0001")).duplicate).toBe(true);
    // Another session takes it over only from the assignee the caller checked.
    expect(code(() => takeWork(store, ACTOR, take("sk-0001", OTHER)))).toBe("work-taken");
    takeWork(store, ACTOR, take("sk-0001", OTHER, SESSION.name));
    takeWork(store, ACTOR, take("sk-0002", OTHER));
    expect(at("sk-0001")).toMatchObject({
      assignee: { session: OTHER.name },
      previous: [{ conversation: SESSION.conversation, session: SESSION.name }],
      takenFrom: SESSION.name,
    });
    expect(store.events({ kinds: ["work.started"] })).toHaveLength(2);
    expect(sessionWork(store, SESSION.name)).toEqual({
      items: [],
      lost: [{ item: "sample-kit:sk-0001", session: OTHER.name }],
    });
    // A start after the take-over empties what was lost.
    store.append({
      actor: ACTOR,
      key: "session.started:fixture",
      kind: "session.started",
      payload: { session: SESSION.name },
    });
    expect(sessionWork(store, SESSION.name).lost).toEqual([]);
    expect(dropWork(store, ACTOR, { ref: ref("sk-0001") }).record).toMatchObject({
      assignee: null,
      previous: [{ session: SESSION.name }, { session: OTHER.name }],
      state: "started",
      takenFrom: null,
    });
    expect(dropWork(store, ACTOR, { ref: ref("sk-0001") }).duplicate).toBe(true);
    expect(sessionWork(store, OTHER.name)).toEqual({ items: ["sample-kit:sk-0002"], lost: [] });
    store.append({
      actor: ACTOR,
      key: "session.left:fixture",
      kind: "session.left",
      payload: { lead: null, crew: OWNER, session: OTHER.name },
    });
    expect(at("sk-0002")).toMatchObject({ assignee: null, previous: [{ session: OTHER.name }] });
    store.close();
  });
});
