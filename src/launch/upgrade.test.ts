import assert from "node:assert/strict";

import { test } from "vitest";

import { runStart } from "./sessions/start.ts";
import { command } from "./testing/command.ts";
import { role } from "./testing/coordinationKit.ts";
import { RUNNING, STOPPED } from "./testing/deliveryKit.ts";
import { id, workspace } from "./testing/workspace.ts";
import { whileReplaceable } from "./upgrade.ts";

const start = command(runStart);
const ada = (cwd: string) => [
  role("ada", { cwd }, { conversation: id(1), harness: "claude" as const }),
];

test("the kit is replaced while sessions run, when no delivery is managed", async (t) => {
  const { ports, root, run } = workspace(t, ada);
  await run(start);
  ports.dk = () => assert.fail("no delivery is configured");
  assert.equal(
    whileReplaceable(ports, root, () => "done"),
    "done",
  );
});

test("the kit is not replaced while the managed runner runs or may run", (t) => {
  const { ports, root } = workspace(t, ada, { delivery: { managed: true } });
  let runner: unknown = STOPPED;
  let status = 0;
  ports.dk = () => ({ status, stdout: JSON.stringify(runner) });
  const replace = () => whileReplaceable(ports, root, () => "done");
  assert.equal(replace(), "done");
  runner = RUNNING;
  assert.throws(replace, {
    code: "runner-running",
    message: /delivery-kit runner stop; session start/,
  });
  runner = STOPPED;
  status = 1;
  assert.throws(replace, { code: "runner-unknown" });
  status = 0;
  runner = { ...STOPPED, schema: 1 };
  assert.throws(replace, { code: "runner-unknown" });
  runner = {};
  assert.throws(replace, { code: "runner-unknown", message: /the delivery runner runs: / });
});
