import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { withWorkspaceLifecycle } from "./workspaceLifecycle.ts";

test("the lifecycle lock excludes other commands until its operation ends", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "sessions-lock-"));
  t.onTestFinished(() => rmSync(stateDir, { recursive: true }));
  await withWorkspaceLifecycle({ stateDir }, async () => {
    await Promise.resolve();
    await assert.rejects(
      withWorkspaceLifecycle({ stateDir }, () => assert.fail("duplicate lock"), 0.1),
      /^Error: Another command is changing sessions\. Run this again when it ends \(lock: /,
    );
  });
  assert.equal(await withWorkspaceLifecycle({ stateDir }, async () => "released"), "released");
});
