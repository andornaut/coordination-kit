import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { test, vi } from "vitest";

import { processFailure } from "../delivery/kitProcess.ts";
import { runTmux, sendKeys } from "./tmux.ts";

test("no key goes to a pane for Grok", () => {
  const tmux = vi.fn(() => "sent");
  assert.throws(() => sendKeys(tmux, "%1", "grok", "Enter"), /presses no key in Grok/);
  assert.equal(tmux.mock.calls.length, 0);
});

test("a missing command is named with what to do about it", () => {
  vi.stubEnv("PATH", "/nonexistent");
  assert.throws(() => runTmux(["list-panes"]), {
    // The observation of the panes takes this for no panes.
    code: "ENOENT",
    message: "tmux is not installed, or not on PATH",
  });
  assert.equal(
    processFailure(spawnSync("pi-roam", ["start"], { encoding: "utf8" })),
    "pi-roam is not installed, or not on PATH",
  );
});
