import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { holdLock } from "../files/lock.ts";
import {
  setWorkspaceWakePaused,
  wakePauseFile,
  withWorkspaceWake,
  workspaceWakePaused,
} from "./workspaceWake.ts";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "workspace-wake-"));
}

it("skips a wake while a pause or resume holds the lock", () => {
  const varDir = scratch();
  expect(withWorkspaceWake({ varDir }, () => "sent")).toBe("sent");
  const lock = holdLock(join(varDir, "workspace-wakes.lock"));
  try {
    expect(withWorkspaceWake({ varDir }, () => "sent")).toBeUndefined();
  } finally {
    lock.release();
  }
});

it("reports a lock that cannot be taken instead of skipping the wake", () => {
  const varDir = scratch();
  mkdirSync(join(varDir, "workspace-wakes.lock"));
  expect(() => withWorkspaceWake({ varDir }, () => "sent")).toThrow("EISDIR");
});

it("keeps wakes paused while the pause file is broken, and resumes them", async () => {
  const layout = { varDir: scratch() };
  writeFileSync(wakePauseFile(layout), "{");
  expect(workspaceWakePaused(layout)).toBe(true);
  expect(withWorkspaceWake(layout, () => "sent")).toBeUndefined();
  await setWorkspaceWakePaused(layout, true);
  expect(workspaceWakePaused(layout)).toBe(true);
  await setWorkspaceWakePaused(layout, false);
  expect(withWorkspaceWake(layout, () => "sent")).toBe("sent");
});
