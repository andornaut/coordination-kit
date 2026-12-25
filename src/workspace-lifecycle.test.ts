import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { lockFailure, withWorkspaceLifecycle } from "./workspace-lifecycle.ts";

test("the lifecycle lock excludes other commands until its operation ends", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "sessions-lock-"));
  t.onTestFinished(() => rmSync(stateDir, { recursive: true }));
  await withWorkspaceLifecycle({ stateDir }, async () => {
    await Promise.resolve();
    await assert.rejects(
      withWorkspaceLifecycle({ stateDir }, () => assert.fail("duplicate lock"), 0.1),
      /^Error: Another workspace-kit command is changing sessions\. Run this again when it ends \(lock: /,
    );
  });
  assert.equal(await withWorkspaceLifecycle({ stateDir }, async () => "released"), "released");
});

test("a lock failure tells contention from a missing or failing flock", () => {
  const failure = (fields: object) =>
    lockFailure("/state/lock", Object.assign(new Error("Command failed: flock"), fields)).message;
  assert.equal(
    failure({ status: 1 }),
    "Another workspace-kit command is changing sessions. Run this again when it ends (lock: /state/lock)",
  );
  assert.equal(failure({ code: "ENOENT" }), "flock is not installed or not on PATH");
  assert.equal(
    failure({ status: 64, stderr: Buffer.from("flock: bad descriptor\n") }),
    "Cannot lock the workspace: flock: bad descriptor",
  );
});
