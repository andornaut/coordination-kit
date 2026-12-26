import { expect, it } from "vitest";

import { MANUAL_LIST_REQUIRED, readForm, recordedEvent, RENAME_KIND } from "./recorded.ts";
import type { StoredEvent } from "./types.ts";

const EVENT: StoredEvent = {
  actor: { address: "dogs/tech", conversation: null },
  at: "2026-11-22T00:00:00.000Z",
  hash: "b".repeat(64),
  key: "test.noted:1",
  kind: "test.noted",
  payload: {},
  prevHash: "a".repeat(64),
  seq: 1,
};

it("records the current field names under the names of the journal, at every depth", () => {
  const event: StoredEvent = {
    ...EVENT,
    payload: {
      address: "dogs/tech",
      fromAddress: "project",
      projects: [{ project: "dogs", roles: ["dogs/tech"] }],
    },
  };
  const recorded = recordedEvent(event);
  expect(recorded.actor).toEqual({ conversation: null, crew: "dogs/tech" });
  expect(recorded.payload).toEqual({
    apps: [{ app: "dogs", crews: ["dogs/tech"] }],
    crew: "dogs/tech",
    fromCrew: "project",
  });
  expect(readForm(recorded)).toEqual(event);
});

it.each([
  ["wake.refused", "reason"],
  ["wake.completed", "detail"],
])("records the command and the reason of %s under their first names", (kind, field) => {
  const event: StoredEvent = {
    ...EVENT,
    kind,
    payload: { listCommand: "ck msg list", [field]: MANUAL_LIST_REQUIRED },
  };
  const recorded = recordedEvent(event);
  expect(recorded.payload).toEqual({ inbox: "ck msg list", [field]: "manual-inbox-required" });
  expect(readForm(recorded)).toEqual(event);
});

it.each([
  ["project", "app"],
  ["role", "crew"],
])("records a rename of a %s as %s", (kind, recordedKind) => {
  const event: StoredEvent = { ...EVENT, kind: RENAME_KIND, payload: { from: "a", kind, to: "b" } };
  const recorded = recordedEvent(event);
  expect(recorded.payload).toEqual({ from: "a", kind: recordedKind, to: "b" });
  expect(readForm(recorded)).toEqual(event);
});
