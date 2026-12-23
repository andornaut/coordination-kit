import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { lockFailure, resumeLock } from "./workspace-lifecycle.ts";

test("resume lock excludes concurrent helpers across an await and releases on descriptor close", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sessions-lock-"));
  t.onTestFinished(() => rmSync(root, { recursive: true }));
  const path = join(root, "lock");
  await resumeLock(path, async () => {
    await Promise.resolve();
    await assert.rejects(
      () => resumeLock(path, () => assert.fail("duplicate lock")),
      /Resume lock unavailable: another Workspace Kit command holds/,
    );
  });
  assert.equal(await resumeLock(path, () => "released"), "released");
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
