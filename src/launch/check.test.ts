import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { validateConfig } from "../core/configuration/config.ts";
import { checkSessions } from "./check.ts";
import { installKit } from "./testing/installedKit.ts";
import { codes, emptyRoot } from "./testing/workspace.ts";
import type { Ports } from "./types.ts";

/** A root with the app example of the crew example/ops, and without Delivery Kit. */
function workspace(t: TestContext) {
  const root = emptyRoot(t);
  const calls: string[][] = [];
  const delivery = { problems: [] as unknown[], warnings: [] as unknown[] };
  const ports: Omit<Ports, "coordination"> = {
    dk: (args) => {
      calls.push(args);
      const ok = !delivery.problems.length;
      const apps = [{ appId: "example", config: root, ...delivery }];
      const reply = { apps, ok, problems: [], schema: 1, warnings: [] };
      return { status: ok ? 0 : 1, stdout: JSON.stringify(reply) };
    },
    env: { HOME: root },
  };
  const crews = {
    apps: { example: {} },
    crews: { "example/ops": { cwd: root } },
    root,
    sessions: {},
  };
  const run = (launch: object = {}, crewList = crews) => {
    const config = validateConfig({ apps: { example: { path: "." } }, launch, schema: 3 });
    return checkSessions(ports, crewList, config.launch!);
  };
  return { calls, crews, delivery, ports, root, run };
}

test("Delivery Kit is needed and called only when the settings or an app configure delivery", (t) => {
  const { calls, root, run } = workspace(t);
  const none = { problems: [], warnings: [] };
  assert.deepEqual(run({ delivery: { managed: false, notify: [] } }), none);
  const settings = `${join(root, "coordination-kit.json")}/launch/delivery`;
  assert.deepEqual(run({ delivery: { managed: true } }).problems, [
    {
      code: "kit-missing",
      message:
        "not installed at the root (accepted versions >=31.0.0 <33.0.0). " +
        `Delivery is configured by ${settings}`,
      subject: "delivery-kit",
    },
  ]);

  installKit(root, "delivery-kit");
  assert.deepEqual(run(), none);
  assert.deepEqual(calls, []);
  assert.deepEqual(run({ delivery: { managed: true } }), none);
  // The delivery-kit.json of an app counts also when its link is broken.
  symlinkSync("missing.json", join(root, "delivery-kit.json"));
  assert.deepEqual(run(), none);
  assert.deepEqual(calls, [
    ["check", "--root", root],
    ["check", "--root", root],
  ]);
});

test("the problems of Delivery Kit keep their code and path, and its failure is one", (t) => {
  const { delivery, ports, root, run } = workspace(t);
  installKit(root, "delivery-kit");
  const invalid = { code: "config-invalid", message: "bad", path: join(root, "delivery-kit.json") };
  delivery.problems = [invalid];
  delivery.warnings = [{ code: "gate-slow", message: "slow gate" }];
  const managed = { delivery: { managed: true } };
  assert.deepEqual(run(managed), {
    problems: [{ ...invalid, subject: "example" }],
    warnings: [{ code: "gate-slow", message: "slow gate", subject: "example" }],
  });
  ports.dk = () => ({ status: 2, stderr: "store locked", stdout: "" });
  assert.deepEqual(run(managed).problems, [
    {
      code: "delivery-check-failed",
      message: "check failed: store locked",
      subject: "delivery-kit",
    },
  ]);
});

test("a notify address that is no crew or app is a problem", (t) => {
  const { root, run } = workspace(t);
  installKit(root, "delivery-kit");
  const { problems } = run({ delivery: { notify: ["example", "example/ops", "nobody"] } });
  assert.deepEqual(problems, [
    {
      code: "notify-address-unknown",
      message: "no crew or app nobody",
      subject: `${join(root, "coordination-kit.json")}/launch/delivery/notify`,
    },
  ]);
});

test("a Claude session that moves needs readable settings in its working directory", (t) => {
  const { crews, root, run } = workspace(t);
  const cwd = join(root, "app");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".claude/settings.json"), "{");
  const session = { claudeLaunchCwd: root, crew: "example/ops", cwd, harness: "claude" as const };
  assert.deepEqual(codes(run({}, { ...crews, sessions: { ops: session } })), [
    "claude-settings-invalid",
  ]);
});
