import assert from "node:assert/strict";

import { test } from "vitest";

import { printReport } from "./report.ts";

const report = {
  schema: 3,
  complete: true,
  sessions: [
    {
      name: "ada",
      crew: "ada",
      lead: true,
      harness: "claude",
      state: "live",
      pane: "%5",
      busy: true,
    },
    { name: "ada-2", crew: "ada", harness: "codex", state: "scheduled" },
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
  detachedOutput: "/s/detached-output.log",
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
      "  ada (claude, lead, pane %5): live, busy, items ada:ada-0001",
      "  ada-2 (codex, ada): scheduled",
      "  ada-tech (pi, ada/tech): blocked",
      "Output of the detached command: /s/detached-output.log",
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
    kits: {
      installed: { coordinationKit: "29.0.0", deliveryKit: null, workspaceKit: null },
      unreadable: { workspaceKit: "/w/package.json: not JSON" },
    },
    changed: ["/w/package.json"],
    sessions: [],
    problems: [],
    warnings: [
      { code: "w", message: "look here", subject: "ada", path: "docs/a.md", line: 3 },
      { code: "x", message: "/w/a.json: unreadable", path: "/w/a.json" },
      { code: "y", message: "no remote", subject: "ada", path: "." },
    ],
    next: ["workspace-kit start"],
  });
  assert.equal(
    text,
    "Kits:\n  coordinationKit 29.0.0\n  deliveryKit missing\n  workspaceKit unreadable\n" +
      "Changed files:\n  /w/package.json\n" +
      "Sessions: none\nWarnings:\n  ada: docs/a.md:3: look here [w]\n  /w/a.json: unreadable [x]\n" +
      "  ada: no remote [y]\n" +
      "No problems.\nNext:\n  workspace-kit start",
  );
});
