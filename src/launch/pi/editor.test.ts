import assert from "node:assert/strict";

import { test } from "vitest";

import { editorObstacle, viewEditor } from "./editor.ts";

const WIDTH = 60;
const RULE = "─".repeat(WIDTH);
/** The rule of an editor that hides 9 lines, in DIRECTION. */
const more = (direction: string) => `${"─".repeat(24)} ${direction} 9 more ${"─".repeat(26)}`;
const FOOTER = ["~/ada (main)", "0.0%/200k (auto)", "a status line"];

/** What the editor holds on a screen of LINES with the cursor in the row CURSOR. */
function draftIn(lines: string[], cursor: number, mode = "0") {
  const view = viewEditor(() => [`${mode} ${cursor} ${WIDTH}`, ...lines].join("\n"), "%1");
  return { draft: view.draft, obstacle: editorObstacle(view) };
}

test("the editor is between the rules around the cursor, whatever is around it", () => {
  assert.equal(more("↑").length, WIDTH);
  // A conversation can quote an editor, and a widget below it can have rules.
  const quoted = [RULE, "a quoted draft", RULE, "a widget above"];
  const widget = [RULE, "", RULE, RULE, "text", RULE];
  for (const [content, cursor, draft] of [
    [[""], 0, false],
    // White space alone is no draft.
    [["   ", ""], 1, false],
    [["draft"], 0, true],
    // The cursor can be in an empty line of the draft.
    [["draft", "", "end"], 1, true],
    // A rule in the draft is narrower than the pane.
    [["─".repeat(WIDTH - 1), ""], 1, true],
  ] as [string[], number, boolean][]) {
    const lines = [...quoted, RULE, ...content, RULE, ...widget, ...FOOTER];
    assert.equal(draftIn(lines, quoted.length + 1 + cursor).draft, draft, JSON.stringify(content));
  }
});

test("lines that a scrolled editor hides are a draft", () => {
  for (const [top, bottom] of [
    [more("↑"), RULE],
    [RULE, more("↓")],
  ]) {
    assert.equal(draftIn([top!, "", "", bottom!, ...FOOTER], 1).draft, true);
  }
});

test("a pane without an editor is busy, and so is one with a draft or in copy mode", () => {
  const empty = [RULE, "", RULE, ...FOOTER];
  assert.deepEqual(draftIn(empty, 1), { draft: false, obstacle: null });
  assert.match(draftIn(empty, 1, "1").obstacle!, /copy mode/);
  assert.match(draftIn([RULE, "text", RULE], 1).obstacle!, /holds a draft/);
  // The cursor is on a rule or outside the rules, or a dialog has none.
  for (const [lines, cursor] of [
    [empty, 0],
    [empty, 2],
    [empty, 4],
    [["", RULE, ...FOOTER], 0],
    [["Trust this folder?", "> Yes"], 1],
  ] as [string[], number][]) {
    const { draft, obstacle } = draftIn(lines, cursor);
    assert.equal(draft, null);
    assert.match(obstacle!, /shows no Pi editor/);
  }
});
