import assert from "node:assert/strict";

import { test } from "vitest";

import { printReport } from "./report.ts";

const report = {
  schema: 3,
  complete: true,
  sessions: [
    { name: "ada", crew: "ada", harness: "claude", state: "live", busy: true },
    {
      name: "ada-tech",
      crew: "ada/tech",
      harness: "pi",
      state: "blocked",
      reason: "a prompt waits",
    },
  ],
  crewCheck: { sessions: [{ name: "ada", items: ["ada:ada-0001"] }] },
  coordination: {
    crews: {
      ada: { pendingQuestions: 1, unread: 2 },
      "ada/tech": { pendingQuestions: 0, unread: 0 },
    },
  },
  wakes: { paused: false },
  delivery: { managed: true, runner: { status: "running" } },
  problems: [{ code: "session-blocked", message: "ada-tech: a prompt waits", subject: "ada-tech" }],
  warnings: [],
};

function printed(format: "text" | "json", value: object): string {
  let text = "";
  printReport({ output: (line) => (text = line) }, { format }, value);
  return text;
}

test("a report is short text for its reader, and whole as JSON for a tool", () => {
  assert.equal(
    printed("text", report),
    [
      "Sessions:",
      "  ada (claude): live, busy, items ada:ada-0001",
      "  ada-tech (pi, ada/tech): blocked",
      "Open in the crews:",
      "  ada: pending questions 1, unread messages 2",
      "Wakes: running",
      "Delivery runner: running",
      "Problems:",
      "  ada-tech: a prompt waits [session-blocked]",
    ].join("\n"),
  );
  assert.deepEqual(JSON.parse(printed("json", report)), report);
});

test("the text of a report without problems says so, and names the next commands", () => {
  const text = printed("text", {
    kits: { coordinationKit: "29.0.0", deliveryKit: null },
    changed: ["/w/package.json"],
    problems: [],
    warnings: [{ code: "w", message: "look here", subject: "ada" }],
    next: ["workspace-kit start"],
  });
  assert.equal(
    text,
    "Kits:\n  coordinationKit 29.0.0\n  deliveryKit missing\nChanged files:\n  /w/package.json\n" +
      "Warnings:\n  ada: look here [w]\nNo problems.\nNext:\n  workspace-kit start",
  );
});
