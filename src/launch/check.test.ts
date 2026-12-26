import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import workspacePackage from "../../package.json" with { type: "json" };
import { runCheck } from "./check.ts";
import { command } from "./testing/command.ts";
import { coordinationKit, crew, type FixtureState } from "./testing/coordinationKit.ts";
import { installKit } from "./testing/installedKit.ts";
import { codes, emptyRoot, id } from "./testing/workspace.ts";
import type { Ports } from "./types.ts";

const check = command(runCheck, "check");

/**
 * A root with the crew example/ops, Coordination Kit and Workspace Kit, and without Delivery Kit. Its ports
 * fail when check inspects a process or a pane.
 */
function workspace(t: TestContext) {
  const root = emptyRoot(t);
  installKit(root);
  installKit(root, "workspace-kit", "0.5.1");
  const state: FixtureState = {
    revision: 1,
    crews: [crew("example/ops", { cwd: root }, { conversation: id(1) })],
  };
  const ck = coordinationKit(state);
  const dkCalls: string[][] = [];
  const delivery = { problems: [] as unknown[], warnings: [] as unknown[] };
  let report: any;
  const ports: Ports = {
    ck,
    processes: () => assert.fail("check inspects no process"),
    panes: () => assert.fail("check inspects no pane"),
    output: (text) => (report = JSON.parse(text)),
    dk: (args) => {
      dkCalls.push(args);
      const ok = !delivery.problems.length;
      const apps = [{ appId: "example", config: root, ...delivery }];
      const reply = { schema: 1, apps, ok, problems: [], warnings: [] };
      return { status: ok ? 0 : 1, stdout: JSON.stringify(reply) };
    },
  };
  return {
    ck,
    delivery,
    dkCalls,
    ports,
    root,
    /** Run check with the settings SETTINGS. */
    run: (settings: object = {}) => {
      writeFileSync(join(root, "workspace-kit.json"), JSON.stringify({ schema: 7, ...settings }));
      return { code: check(ports, ["--root", root]), report };
    },
    state,
  };
}

test("a passing check reports the revision, the kits and the check of each kit", (t) => {
  const { dkCalls, root, run } = workspace(t);
  installKit(root, "delivery-kit");
  const { code, report } = run({ delivery: { managed: true } });
  assert.equal(code, 0);
  assert.deepEqual(dkCalls, [["check", "--root", root]]);
  assert.deepEqual(report.kits.installed, {
    coordinationKit: "32.2.0",
    deliveryKit: "31.0.0",
    workspaceKit: "0.5.1",
  });
  assert.equal(report.kits.running, workspacePackage.version);
  assert.deepEqual(report, {
    schema: 4,
    ok: true,
    revision: 1,
    kits: report.kits,
    coordination: { check: { schema: 1, apps: [], ok: true, problems: [], warnings: [] } },
    delivery: {
      managed: true,
      configuredBy: [`${join(root, "workspace-kit.json")}/delivery`],
      check: {
        schema: 1,
        apps: [{ appId: "example", config: root, problems: [], warnings: [] }],
        ok: true,
        problems: [],
        warnings: [],
      },
    },
    problems: [],
    warnings: [],
  });
});

test("Delivery Kit is needed and called only when the settings or an app configure delivery", (t) => {
  const { dkCalls, root, run } = workspace(t);
  const unconfigured = { managed: false, configuredBy: [], check: null };
  const without = run({ delivery: { managed: false, notify: [] } });
  assert.deepEqual([without.code, without.report.problems], [0, []]);
  assert.deepEqual(without.report.delivery, unconfigured);

  const settings = `${join(root, "workspace-kit.json")}/delivery`;
  const managed = run({ delivery: { managed: true } });
  assert.equal(managed.code, 1);
  assert.deepEqual(managed.report.problems, [
    {
      code: "kit-missing",
      message:
        `not installed at the workspace root (peer range ${managed.report.kits.peerRanges.deliveryKit}). ` +
        `Delivery is configured by ${settings}`,
      subject: "delivery-kit",
    },
  ]);
  assert.deepEqual(managed.report.delivery, {
    managed: true,
    configuredBy: [settings],
    check: null,
  });

  // The delivery-kit.json of an app counts also when its link is broken.
  const appConfig = join(root, "delivery-kit.json");
  symlinkSync("missing.json", appConfig);
  const byApp = run();
  assert.deepEqual(codes(byApp.report), ["kit-missing"]);
  assert.deepEqual(byApp.report.delivery.configuredBy, [appConfig]);
  assert.deepEqual(dkCalls, []);

  rmSync(appConfig);
  installKit(root, "delivery-kit");
  const installed = run();
  assert.equal(installed.code, 0);
  assert.deepEqual(installed.report.delivery, unconfigured);
  assert.deepEqual(dkCalls, []);
});

test("a Delivery Kit outside the peer range is a problem, also without delivery", (t) => {
  const { root, run } = workspace(t);
  for (const version of ["30.2.0", "33.0.0"]) {
    installKit(root, "delivery-kit", version);
    assert.deepEqual(run().report.problems, [
      {
        code: "kit-unsupported",
        message: `version ${version} is outside the peer range >=31.0.0 <33.0.0`,
        subject: "delivery-kit",
      },
    ]);
  }
});

test("a notify address that is no crew or app is a problem", (t) => {
  const { root, run } = workspace(t);
  installKit(root, "delivery-kit");
  const { code, report } = run({ delivery: { notify: ["example", "example/ops", "nobody"] } });
  assert.equal(code, 1);
  assert.deepEqual(report.problems, [
    {
      code: "notify-address-unknown",
      message: "no crew or app nobody",
      subject: `${join(root, "workspace-kit.json")}/delivery/notify`,
    },
  ]);
});

test("a crew whose working directory is missing is a problem", (t) => {
  const { root, run, state } = workspace(t);
  const missing = join(root, "tech");
  state.crews.push(crew("example/tech", { cwd: missing }));
  assert.deepEqual(run().report.problems, [
    {
      code: "working-directory-missing",
      message: `working directory missing: ${missing}`,
      subject: "example/tech",
    },
  ]);
  mkdirSync(missing);
  assert.deepEqual(run().report.problems, []);
});

test("invalid settings are a problem, and the rest of the check still runs", (t) => {
  const { run, state } = workspace(t);
  state.problems = [{ code: "work-files-missing", message: "does not exist" }];
  const { code, report } = run({ schema: 6 });
  assert.equal(code, 1);
  assert.deepEqual(codes(report), ["config-invalid", "work-files-missing"]);
  assert.match(report.problems[0].message, /schema must be 7/);
  assert.equal(report.delivery.managed, null);
});

test("the problems and warnings of the other kits keep their code, path and line", (t) => {
  const { delivery, root, run, state } = workspace(t);
  installKit(root, "delivery-kit");
  const missing = {
    code: "work-files-missing",
    message: "does not exist",
    path: "docs/work",
    line: 3,
    subject: "example",
  };
  const deprecated = { code: "config-deprecated", message: "old", path: "coordination-kit.json" };
  const invalid = {
    code: "config-invalid",
    message: "/loadLimit: must be a number above 0; use pause to hold deliveries",
    path: join(root, "delivery-kit.json"),
  };
  const slow = { code: "gate-slow", message: "slow gate", path: join(root, "delivery-kit.json") };
  state.problems = [missing];
  state.warnings = [deprecated];
  delivery.problems = [invalid];
  delivery.warnings = [slow];
  const { code, report } = run({ delivery: { managed: true } });
  assert.equal(code, 1);
  assert.deepEqual([report.coordination.check.ok, report.delivery.check.ok], [false, false]);
  // Delivery Kit names the app apart from the problem.
  assert.deepEqual(report.problems, [missing, { ...invalid, subject: "example" }]);
  assert.deepEqual(report.warnings, [deprecated, { ...slow, subject: "example" }]);
});

test("a call of another kit that fails is a problem and does not end the check", (t) => {
  const { ck, ports, root, run } = workspace(t);
  installKit(root, "delivery-kit");
  const failure = { status: 2, stdout: "", stderr: "store locked" };
  const { dk } = ports;
  for (const [failing, code, subject] of [
    ["crew list", "crew-list-unavailable", "coordination-kit"],
    ["check", "coordination-check-failed", "coordination-kit"],
    ["delivery", "delivery-check-failed", "delivery-kit"],
  ]) {
    ports.ck = (dir, args, env) =>
      args.slice(0, 2).join(" ") === failing ? failure : ck(dir, args, env);
    ports.dk = failing === "delivery" ? () => failure : dk!;
    const { code: exit, report } = run({ delivery: { managed: true } });
    assert.equal(exit, 1);
    assert.deepEqual(
      report.problems.map((found: any) => [found.code, found.subject]),
      [[code, subject]],
    );
    assert.match(report.problems[0].message, /store locked/);
  }
});

test("a stale wake server or an unreadable store is no problem of check, which reads neither", (t) => {
  const { ck, run, state } = workspace(t);
  state.coordination = {
    store: { status: "unavailable", reason: "store-unreadable" },
    staleServers: [{ session: "example-ops", crew: "example/ops" }],
  };
  const { code, report } = run();
  assert.deepEqual([code, report.problems], [0, []]);
  assert.ok(!ck.calls.some(({ args }) => args[0] === "status"));
});
