import assert from "node:assert/strict";

import { test } from "vitest";

import { loadLayout } from "../core/configuration/layout.ts";
import { readCrewList } from "./coordinationCli.ts";
import { runStart } from "./sessions/start.ts";
import { whileStopped } from "./stopped.ts";
import { command } from "./testing/command.ts";
import { crew } from "./testing/coordinationKit.ts";
import { RUNNER, STOPPED } from "./testing/deliveryKit.ts";
import { id, workspace } from "./testing/workspace.ts";

const start = command(runStart, "start");

test("an operation that replaces the kit runs only while no session and no runner runs", async (t) => {
  const settings = { delivery: { managed: true } };
  const { frontend, ports, root, run } = workspace(
    t,
    (dir) => [crew("ada", { cwd: dir }, { conversation: id(1), harness: "claude" })],
    settings,
  );
  let runner: unknown = STOPPED;
  ports.dk = () => ({ status: 0, stdout: JSON.stringify(runner) });
  const operation = () => {
    const { launch } = loadLayout(root).config;
    return whileStopped(ports, readCrewList(ports, root), launch!, () => "done");
  };
  assert.equal(operation(), "done");
  await run(start);
  assert.throws(operation, {
    code: "workspace-running",
    message: "stop the sessions first, with crew stop --all outside them: ada (live)",
  });
  frontend("ada").exit();
  assert.equal(operation(), "done");

  runner = { runner: RUNNER };
  assert.throws(operation, { code: "workspace-running", message: /with crew stop --all$/ });
  runner = {};
  assert.throws(operation, { code: "running-unknown", message: /the delivery runner runs: / });
  runner = STOPPED;
  ports.panes = () => {
    throw new Error("tmux inspection unavailable");
  };
  assert.throws(operation, { code: "running-unknown", message: /sessions run: tmux inspection/ });
});
