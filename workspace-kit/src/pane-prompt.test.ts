import assert from "node:assert/strict";

import { test } from "vitest";

import { classifyPane } from "./pane-prompt.ts";
import { CHANNELS_DIALOG } from "./testing/fake-claude.ts";

test("only the exact highlighted channel dialog is confirmable", () => {
  const exit = CHANNELS_DIALOG.replace("❯ 1.", "  1.").replace("  2.", "❯ 2.");
  for (const [text, kind] of [
    [CHANNELS_DIALOG, "channels"],
    // Enter would exit Claude.
    [exit, "other-prompt"],
    [CHANNELS_DIALOG.replace("server:coordination-kit", "server:other"), "other-prompt"],
    [`${CHANNELS_DIALOG}\n> draft text`, "other-prompt"],
    ["Do you trust the files in this folder?\n❯ 1. Yes\n  2. No", "trust"],
    [
      "WARNING: Claude Code running in Bypass Permissions mode\n❯ 1. No, exit\n  2. Yes, I accept",
      "other-prompt",
    ],
    ["Welcome back\n", "none"],
  ]) {
    assert.equal(classifyPane(text!), kind, text);
  }
});
