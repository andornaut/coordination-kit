import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { holdLock } from "../files/lock.ts";
import { withWorkspaceWake } from "./workspaceWake.ts";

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
