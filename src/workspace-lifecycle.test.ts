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
      /Resume lock unavailable: another Workspace Kit command holds/,
    );
  });
  assert.equal(await withWorkspaceLifecycle({ stateDir }, async () => "released"), "released");
});

test("a lock failure tells contention from a missing or failing flock", () => {
  const failure = (fields: object) =>
    lockFailure("/state/lock", Object.assign(new Error("Command failed: flock"), fields)).message;
  assert.match(failure({ status: 1 }), /^Resume lock unavailable: another Workspace Kit command/);
  assert.equal(
    failure({ code: "ENOENT" }),
    "Resume lock failed: flock is not installed or not on PATH",
  );
  assert.equal(
    failure({ status: 64, stderr: Buffer.from("flock: bad descriptor\n") }),
    "Resume lock failed: flock could not lock /state/lock: flock: bad descriptor",
  );
});
