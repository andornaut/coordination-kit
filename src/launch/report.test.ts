import assert from "node:assert/strict";

import { test } from "vitest";

import { causeText, type Report } from "./report.ts";

const report = {
  schema: 3,
  ok: false,
  sessions: [
    {
      name: "ada",
      address: "ada",
      lead: true,
      harness: "claude",
      state: "live",
      pane: "%5",
      busy: true,
      waitsForAnswer: true,
    },
    {
      name: "ada-2",
      address: "ada",
      harness: "vibe",
      state: "live",
      startupMessage: { state: "sent", nextAction: "collect it" },
    },
    {
      name: "ada-tech",
      address: "ada/tech",
      harness: "pi",
      state: "blocked",
      reason: "a prompt waits",
    },
  ],
  detachedOutput: "/s/detached-output.log",
  wakes: { paused: false },
  runner: { action: "kept" },
  problems: [{ code: "session-blocked", message: "a prompt waits", subject: "ada/tech (pi)" }],
  warnings: [],
};

const text = (fields: object) => causeText({ schema: 1, ok: true, ...fields } as Report, "hub");

const TEXT = [
  "Sessions in hub:",
  "  ada (claude, lead, pane %5): live, waits for the user's answer, busy",
  "  ada (vibe): live, instructions sent, collect it",
  "  ada/tech (pi): blocked",
  "Output of the detached command: /s/detached-output.log",
  "Wakes: running",
  "Delivery runner: kept",
];
const ERROR = "error: ada/tech (pi): a prompt waits (session-blocked)";

test("problems are the cause of an action that was not done", () => {
  assert.deepEqual(text(report), {
    err: `${ERROR}\n`,
    out: [...TEXT, ""].join("\n"),
  });
});

test("a start names each tmux session that has a live session, and the page of Pi Roam", () => {
  const session = (harness: string, state: string, tmuxSession?: string) => ({
    name: harness,
    address: harness,
    harness,
    state,
    action: "kept",
    ...(tmuxSession ? { tmuxSession } : {}),
    ...(harness === "pi-roam" ? { server: "games" } : {}),
  });
  const next = (sessions: object[]) =>
    causeText({ schema: 7, ok: true, sessions, problems: [], warnings: [] }, "hub").out.split(
      "Next:\n",
    )[1];
  const claude = session("claude", "live", "claude-w");
  assert.equal(
    next([claude, claude, session("codex", "blocked", "codex-w"), session("pi-roam", "live")]),
    "  tmux attach -t claude-w (inside tmux: tmux switch-client -t claude-w)\n" +
      "  The Pi Roam sessions are on the page of the server games\n",
  );
  assert.equal(next([session("codex", "blocked", "codex-w")]), undefined);
});

test("a regroup says why nothing is left to do", () => {
  const line = (action: string, reason?: string) =>
    text({
      sessions: [
        { name: "ada", address: "ada", harness: "claude", action, ...(reason ? { reason } : {}) },
      ],
      problems: [],
      warnings: [],
    }).out.split("\n")[1];
  assert.equal(
    line("unchanged", "The session does not run"),
    "  ada (claude): unchanged, the session does not run",
  );
  assert.equal(
    line("unchanged", "Remote Control is off"),
    "  ada (claude): unchanged, Remote Control is off",
  );
  assert.match(line("scheduled", "This session runs the command")!, /: scheduled, this session/);
  assert.match(line("regrouped", "The session was moved")!, /: regrouped, the session was moved$/);
  assert.equal(line("regrouped"), "  ada (claude): regrouped");
  // A reason that is also a problem is on stderr only.
  assert.equal(line("skipped", "The session is busy"), "  ada (claude): skipped");
});

test("a problem names the most specific thing to fix", () => {
  const { err, out } = text({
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
  });
  assert.equal(out, "No sessions in hub\n");
  assert.equal(
    err,
    "warning: ada:docs/a.md:3: look here (w)\nwarning: /w/a.json: unreadable twice (x)\n" +
      "warning: /a/delivery-kit.json/loadLimit: must be a number (config-invalid)\n" +
      "warning: ada: no remote (y)\n",
  );
});

test("a session that got its instructions before says so in plain words", () => {
  const line = (state: string) =>
    text({
      sessions: [{ name: "ada", address: "ada", harness: "claude", startupMessage: { state } }],
    }).out;
  assert.match(line("taken"), /already has its instructions/);
  assert.match(line("closed"), /already has its instructions/);
  assert.match(line("sent"), /instructions sent/);
});
