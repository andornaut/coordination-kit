import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { PLUGIN_PROTOCOL } from "../../extensions/pi-roam/protocol.ts";
import { validateConfig } from "../core/configuration/config.ts";
import { checkSessions } from "./check.ts";
import { installKit } from "./testing/installedKit.ts";
import { fakePiRoam } from "./testing/piRoam.ts";
import { codes, emptyRoot } from "./testing/workspace.ts";
import type { Ports } from "./types.ts";

/** A root with the project example of the role example/ops, and without Delivery Kit. */
function workspace(t: TestContext) {
  const root = emptyRoot(t);
  const calls: string[][] = [];
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of ["claude", "codex", "pi-roam", "tmux"]) {
    writeFileSync(join(bin, name), "", { mode: 0o755 });
  }
  const delivery = { problems: [] as unknown[], warnings: [] as unknown[] };
  const ports: Omit<Ports, "coordination"> = {
    dk: (args) => {
      calls.push(args);
      const ok = !delivery.problems.length;
      const reply = { ...delivery, projects: [{ projectId: "example", config: root }], schema: 2 };
      return { status: ok ? 0 : 1, stdout: JSON.stringify(reply) };
    },
    env: { HOME: root, PATH: bin },
  };
  const roles = {
    projects: { example: {} },
    roles: { "example/ops": { cwd: root } },
    root,
    sessions: {},
  };
  const run = (launch: object = {}, sessionList = roles) => {
    const config = validateConfig({ projects: { example: { path: "." } }, launch, schema: 4 });
    return checkSessions(ports, sessionList, config);
  };
  return { bin, calls, roles, delivery, ports, root, run };
}

test("Delivery Kit is needed and called only when delivery is configured", (t) => {
  const { calls, root, run } = workspace(t);
  const none = { problems: [], warnings: [] };
  const missing = {
    code: "kit-missing",
    message:
      "delivery configuration needs it installed at the root (accepted versions >=0.38.0 <0.39.0)",
    subject: "delivery-kit",
  };
  assert.deepEqual(run({ delivery: { managed: false, notify: [] } }), none);
  assert.deepEqual(calls, []);
  assert.deepEqual(run({ delivery: { managed: true } }).problems, [missing]);
  assert.deepEqual(calls, []);

  writeFileSync(join(root, "delivery-kit.json"), "{}");
  assert.deepEqual(run().problems, [missing]);
  assert.deepEqual(calls, []);
  installKit(root, "delivery-kit");
  assert.deepEqual(run(), none);
  assert.deepEqual(calls, [["check", "--workspace", root]]);

  rmSync(join(root, "delivery-kit.json"));
  assert.deepEqual(run(), none);
  assert.deepEqual(calls, [["check", "--workspace", root]]);
  assert.deepEqual(run({ delivery: { managed: true } }), none);
  assert.deepEqual(calls, [
    ["check", "--workspace", root],
    ["check", "--workspace", root],
  ]);
});

test("the problems of Delivery Kit keep their code and path, and its failure is one", (t) => {
  const { delivery, ports, root, run } = workspace(t);
  installKit(root, "delivery-kit");
  const invalid = {
    code: "config-invalid",
    message: "bad",
    path: join(root, "delivery-kit.json"),
    subject: "example",
  };
  delivery.problems = [invalid];
  delivery.warnings = [{ code: "gate-slow", message: "slow gate" }];
  const managed = { delivery: { managed: true } };
  assert.deepEqual(run(managed), {
    problems: [invalid],
    warnings: [{ code: "gate-slow", message: "slow gate", subject: "delivery-kit" }],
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

test("a notify address that is no role or project is a problem", (t) => {
  const { root, run } = workspace(t);
  installKit(root, "delivery-kit");
  const { problems } = run({ delivery: { notify: ["example", "example/ops", "nobody"] } });
  assert.deepEqual(problems, [
    {
      code: "notify-address-unknown",
      message: "no role or project nobody",
      subject: `${join(root, "coordination-kit.json")}/launch/delivery/notify`,
    },
  ]);
});

test("a Claude session that moves needs readable settings in its working directory", (t) => {
  const { roles, root, run } = workspace(t);
  const cwd = join(root, "project");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(cwd, ".claude/settings.json"), "{");
  const session = {
    address: "example/ops",
    cwd,
    harness: "claude" as const,
  };
  assert.deepEqual(codes(run({}, { ...roles, sessions: { ops: session } })), [
    "claude-settings-invalid",
  ]);
});

test("a missing tmux or harness is a warning when a session or a setting needs it", (t) => {
  const { bin, roles, run } = workspace(t);
  const session = (harness: string) => ({
    ...roles,
    sessions: { ops: { address: "example/ops", cwd: roles.root, harness } },
  });
  const found = (...args: Parameters<typeof run>) => run(...args).warnings.map(({ code }) => code);
  assert.deepEqual(found({}, session("claude")), []);
  rmSync(join(bin, "tmux"));
  assert.deepEqual(found({}, session("claude")), ["tmux-unavailable"]);
  assert.deepEqual(found({ harnesses: { codex: { model: "m" } } }), ["tmux-unavailable"]);
  assert.deepEqual(found({}, session("pi-roam")), []);
  assert.deepEqual(found(), []);
  rmSync(join(bin, "pi-roam"));
  assert.deepEqual(found({}, session("pi-roam")), ["harness-unavailable"]);
  assert.deepEqual(found({ harnesses: { vibe: {} } }), ["tmux-unavailable", "harness-unavailable"]);
});

test("the Pi Roam plugin is a problem with another protocol, and a warning with only another release", (t) => {
  const { ports, run } = workspace(t);
  const { piRoam, roam } = fakePiRoam();
  ports.piRoam = piRoam;
  const found = () => run({ harnesses: { "pi-roam": { server: "games" } } });
  const none = { problems: [], warnings: [] };
  assert.deepEqual(found(), none);
  const replace =
    "Run pi-roam plugin sources --pi games to see its source, " +
    "pi-roam plugin remove SOURCE --pi games and then pi-roam plugin install \\S+ --yes --pi games$";
  const release = String.raw`https://\S+/v99\.0\.0/coordination-kit-99\.0\.0\.tgz`;
  const next = PLUGIN_PROTOCOL + 1;
  for (const [plugin, problems, warnings, message] of [
    [{}, ["pi-roam-unavailable"], [], `games is too old for this kit\\. ${replace}`],
    [
      { protocol: next, version: "99.0.0" },
      ["pi-roam-unavailable"],
      [],
      `protocol ${next}, this kit ${PLUGIN_PROTOCOL}\\. Upgrade .* ${release} init, .* --global .* ${release}$`,
    ],
    [
      { protocol: PLUGIN_PROTOCOL, version: "0.1.0" },
      [],
      ["pi-roam-plugin-different"],
      `games is version 0\\.1\\.0, older than this kit, \\S+\\. ${replace}`,
    ],
    [
      { protocol: PLUGIN_PROTOCOL, version: "99.0.0" },
      [],
      ["pi-roam-plugin-different"],
      `newer than this kit, \\S+\\. Upgrade .* ${release} init, .* --global .* ${release}$`,
    ],
  ] as const) {
    roam.plugin = plugin;
    const result = found();
    assert.deepEqual([codes(result), codes({ problems: result.warnings })], [problems, warnings]);
    assert.match([...result.problems, ...result.warnings][0]!.message, new RegExp(message));
  }
  roam.failure = "its socket does not answer: ENOENT";
  assert.deepEqual(found(), none);
});

test("an installed Delivery Kit that does not fit is a problem also without delivery", (t) => {
  const { calls, root, run } = workspace(t);
  installKit(root, "delivery-kit", "0.1.0");
  assert.deepEqual(codes(run()), ["kit-unsupported"]);
  assert.deepEqual(calls, []);
});
