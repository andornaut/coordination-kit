import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { test, vi } from "vitest";

import { processFailure } from "../delivery/kitProcess.ts";
import { runTmux } from "./tmux.ts";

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
