import assert from "node:assert/strict";

import { test } from "vitest";

import { idleObstacle, viewPane } from "./pane.ts";

const RULE = "─".repeat(60);
/** The status line of a user, which can say anything. */
const STATUS = "  ada@host$ Haiku 5.5 · 2 shells · 1 monitor";

/** What Claude 2.1.358 shows with FOOTER, below a conversation that ends with LINES. */
function obstacle(footer: string, { jobs = true, lines = ["● ok"] } = {}): string | null {
  const screen = [...lines, "", RULE, "❯\u00a0", RULE, STATUS, footer].join("\n");
  return idleObstacle(
    viewPane(() => `0 5 60\n${screen}`, "%1"),
    jobs,
  );
}

test("background work that the footer counts keeps Claude busy, and other sessions do not", () => {
  for (const footer of [
    "  ⏵⏵ bypass permissions on · 1 shell · ← 1 agent · ↓ to manage",
    "  ⏵⏵ auto mode on · 2 shells",
    "  ⏸ manual mode on · 1 monitor · ← 1 agent · ↓ to manage",
    "  ⏸ plan mode on · 4 background tasks · ← 1 age…",
    "  ⏵⏵ accept edits on · 1 shell · /tasks to see subagents · ← 1 agent · ↓ to manage",
  ]) {
    assert.equal(obstacle(footer), "Claude runs a background job", footer);
    assert.equal(obstacle(footer, { jobs: false }), null, footer);
  }
  for (const footer of [
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents · ↓ to manage",
    "  ? for shortcuts · ← 1 agent",
  ]) {
    assert.equal(obstacle(footer), null, footer);
  }
});

test("what the conversation quotes is no dialog and no turn, and a dialog below it is one", () => {
  const footer = "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent";
  for (const line of [
    "● Trust this folder?",
    "  Do you trust the files in this project?",
    "  Loading development channels",
    "This conversation is archived",
    "❯ 1. Yes",
    "● Press esc to interrupt it",
  ]) {
    assert.equal(obstacle(footer, { lines: [line] }), null, line);
  }
  assert.equal(obstacle(footer, { lines: ["✻ Brewing… (3s · thinking)"] }), "The session is busy");
  assert.equal(obstacle("  ⏵⏵ auto mode on · esc to interrupt"), "The session is busy");
  // A submitted message starts like the prompt, but with a plain space.
  const dialog = ["❯ Move to the project", "", " Trust this folder?", " ❯ No, exit"].join("\n");
  assert.match(
    idleObstacle(
      viewPane(() => `0 3 60\n${dialog}`, "%1"),
      true,
    )!,
    /trust prompt/,
  );
});

test("a subagent, which the footer does not count, keeps Claude busy", () => {
  const footer = "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent · ↓ to manage";
  const lines = ["● ok", "", "✻ Waiting for 1 background agent to finish"];
  assert.equal(obstacle(footer, { lines }), "Claude runs a background job");
  assert.equal(obstacle(footer, { lines: ["  Waiting for 1 background agent to finish"] }), null);
});
