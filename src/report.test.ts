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
      waitsForAnswer: true,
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
  problems: [{ code: "session-blocked", message: "a prompt waits", subject: "ada-tech" }],
  warnings: [],
};

function printed(
  format: "text" | "json",
  value: object,
  problemsAre: "answer" | "cause" = "answer",
): { stdout: string; stderr: string } {
  const lines = { stdout: "", stderr: "" };
  printReport(
    {
      output: (line) => (lines.stdout += line),
      errorOutput: (line) => (lines.stderr += line),
    },
    { format },
    problemsAre,
    value as typeof report,
  );
  return lines;
}

const TEXT = [
  "Sessions:",
  "  ada (claude, lead, pane %5): live, waits for the user's answer, busy, items ada:ada-0001",
  "  ada-2 (codex, ada): scheduled",
  "  ada-tech (pi, ada/tech): blocked",
  "Output of the detached command: /s/detached-output.log",
  "Open in the crews:",
  "  ada: pending questions 1, unread messages 2",
  "Wakes: running",
  "Delivery runner: running",
];
const ERROR = "error: ada-tech: a prompt waits (session-blocked)";

test("problems are the answer of a report and the cause of an action that was not done", () => {
  assert.deepEqual(printed("text", report), {
    stdout: [...TEXT, ERROR, "1 problem"].join("\n"),
    stderr: "",
  });
  assert.deepEqual(printed("text", report, "cause"), { stdout: TEXT.join("\n"), stderr: ERROR });
  // One line of JSON has everything, whatever the problems are.
  for (const problemsAre of ["answer", "cause"] as const) {
    const { stderr, stdout } = printed("json", report, problemsAre);
    assert.equal(stderr, "");
    assert.match(stdout, /^\{"schema":3,"ok":false,.*\}$/);
    assert.deepEqual(JSON.parse(stdout), { ...report, ok: false });
  }
});

test("the text of a report counts its problems, and names the next commands", () => {
  const { stdout } = printed("text", {
    kits: {
      installed: { coordinationKit: "29.0.0", deliveryKit: null, workspaceKit: null },
      unreadable: { workspaceKit: "/w/package.json: not JSON" },
    },
    changed: ["/w/package.json"],
    sessions: [],
    problems: [],
    warnings: [
      { code: "w", message: "look here", subject: "ada", path: "docs/a.md", line: 3 },
      { code: "x", message: "/w/a.json: unreadable\n  twice", path: "/w/a.json" },
      {
        code: "config-invalid",
        message: "/loadLimit: must be a number",
        subject: "ada",
        path: "/a/delivery-kit.json",
      },
      { code: "y", message: "ada: no remote", subject: "ada", path: "." },
    ],
    next: ["workspace-kit start"],
  });
  assert.equal(
    stdout,
    "Kits:\n  coordinationKit 29.0.0\n  deliveryKit missing\n  workspaceKit unreadable\n" +
      "Changed files:\n  /w/package.json\n" +
      "Sessions: none\nNext:\n  workspace-kit start\n" +
      "warning: ada:docs/a.md:3: look here (w)\nwarning: /w/a.json: unreadable twice (x)\n" +
      "warning: /a/delivery-kit.json/loadLimit: must be a number (config-invalid)\n" +
      "warning: ada: no remote (y)\nNo problems, 4 warnings",
  );
});
