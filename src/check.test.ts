import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import { runCheck } from "./check.ts";
import { command } from "./testing/command.ts";
import { coordinationKit, crew, type FixtureState } from "./testing/coordination-kit.ts";
import { installKit } from "./testing/installed-kit.ts";
import type { Ports } from "./types.ts";
import { ConfigMissing } from "./workspace-settings.ts";

const check = command(runCheck, "check");

function workspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".workspace-kit") };
}

const ID = "12345678-1234-1234-1234-123456789abc";

test("check validates configuration and kit installs without inspecting sessions", async (t) => {
  const layout = workspace(t);
  const { root } = layout;
  const write = (value: unknown) =>
    writeFileSync(join(root, "workspace-kit.json"), JSON.stringify(value));
  installKit(layout.root);
  installKit(root, "workspace-kit", "0.5.1");
  let report: any;
  const dkCalls: string[][] = [];
  let deliveryProblems: unknown[] = [];
  const state: FixtureState = {
    revision: 1,
    crews: [crew("example/ops", { cwd: root }, { conversation: ID })],
  };
  const ck = coordinationKit(state);
  const ports: Ports = {
    ck,
    processes: () => assert.fail("check inspects no process"),
    panes: () => assert.fail("check inspects no pane"),
    output: (text) => (report = JSON.parse(text)),
    dk: (args) => {
      dkCalls.push(args);
      const ok = !deliveryProblems.length;
      return {
        status: ok ? 0 : 1,
        stdout: JSON.stringify({
          schema: 1,
          apps: [{ appId: "example", config: root, problems: deliveryProblems, warnings: [] }],
          ok,
          problems: [],
          warnings: [],
        }),
      };
    },
  };
  const args = ["--root", root];
  assert.throws(() => check(ports, args), ConfigMissing);

  write({ schema: 6, delivery: { managed: true } });
  assert.equal(check(ports, args), 1);
  assert.deepEqual(report.problems, [
    {
      code: "kit-missing",
      message:
        `not installed at the workspace root (peer range ${report.kits.peerRanges.deliveryKit}). ` +
        `Delivery is configured by ${join(root, "workspace-kit.json")}/delivery`,
      subject: "delivery-kit",
    },
  ]);
  const { check: skipped } = report.delivery;
  assert.equal(skipped, null);
  // Without delivery settings and a delivery app, the workspace does not need Delivery Kit.
  write({ schema: 6, delivery: { managed: false, notify: [] } });
  assert.equal(check(ports, args), 0);
  assert.deepEqual([report.problems, report.warnings], [[], []]);
  assert.deepEqual({ ...report.delivery }, { managed: false, configuredBy: [], check: null });
  // The delivery-kit.json of an app configures delivery, also when its link is broken.
  const appConfig = join(root, "delivery-kit.json");
  symlinkSync("missing.json", appConfig);
  assert.equal(check(ports, args), 1);
  assert.deepEqual(report.delivery.configuredBy, [appConfig]);
  assert.match(report.problems[0].message, /Delivery is configured by .*\/delivery-kit\.json$/);
  assert.deepEqual(dkCalls, []);
  rmSync(appConfig);
  write({ schema: 6 });
  assert.equal(report.schema, 3);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.ok, false);
  assert.equal(report.kits.installed.coordinationKit, "30.0.0");
  assert.equal(report.kits.installed.deliveryKit, null);
  assert.equal(report.kits.installed.workspaceKit, "0.5.1");

  for (const version of ["29.0.0", "31.0.0"]) {
    // Reported whether delivery is configured or not.
    installKit(root, "delivery-kit", version);
    check(ports, args);
    assert.deepEqual(report.problems, [
      {
        code: "kit-unsupported",
        message: `version ${version} is outside the peer range >=30.0.0 <31.0.0`,
        subject: "delivery-kit",
      },
    ]);
  }
  installKit(root, "delivery-kit", "30.0.0");
  write({ schema: 6, delivery: { managed: true } });
  dkCalls.length = 0;
  assert.equal(check(ports, args), 0);
  assert.deepEqual(dkCalls, [["check", "--root", root]]);
  assert.deepEqual(report, {
    schema: 3,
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

  write({ schema: 6, delivery: { notify: ["nobody"] } });
  assert.equal(check(ports, args), 1);
  assert.deepEqual(report.problems, [
    {
      code: "notify-address-unknown",
      message: "no crew or app nobody",
      subject: `${join(root, "workspace-kit.json")}/delivery/notify`,
    },
  ]);

  // Only the crews of the selected sessions need their directory.
  write({ schema: 6 });
  const missing = join(root, "tech");
  state.crews.push(crew("example/tech", { cwd: missing }));
  check(ports, args);
  assert.deepEqual(report.problems, [
    {
      code: "working-directory-missing",
      message: `working directory missing: ${missing}`,
      subject: "example/tech",
    },
  ]);
  check(ports, [...args, "example/ops"]);
  assert.deepEqual(report.problems, []);
  state.crews.splice(1);

  write({ deliveryStartup: "coordinator" });
  check(ports, args);
  const [invalid] = report.problems as { code: string; message: string }[];
  assert.equal(invalid?.code, "config-invalid");
  assert.match(String(invalid?.message), /schema must be 6/);
  assert.equal(report.delivery.managed, null);

  write({ schema: 6, delivery: { managed: true } });
  // Coordination Kit's problems and warnings keep their own codes, path and line.
  const missingDirectory = {
    code: "work-files-missing",
    message: "does not exist",
    path: "docs/work",
    line: 3,
    subject: "example",
  };
  const deprecated = {
    code: "config-deprecated",
    message: "fixture is deprecated",
    path: "coordination-kit.json",
  };
  state.problems = [missingDirectory];
  state.warnings = [deprecated];
  // Delivery Kit's problems keep their own codes, with the app as subject.
  const configInvalid = {
    code: "config-invalid",
    message: "/loadLimit: must be a number above 0; use pause to hold deliveries",
    path: join(root, "delivery-kit.json"),
  };
  deliveryProblems = [configInvalid];
  assert.equal(check(ports, args), 1);
  assert.equal(report.coordination.check.ok, false);
  assert.equal(report.delivery.check.ok, false);
  assert.deepEqual(report.problems, [
    {
      code: "work-files-missing",
      message: "does not exist",
      subject: "example",
      path: "docs/work",
      line: 3,
    },
    { ...configInvalid, subject: "example" },
  ]);
  assert.deepEqual(report.warnings, [deprecated]);

  // Without delivery, an installed Delivery Kit is not called.
  write({ schema: 6 });
  dkCalls.length = 0;
  assert.equal(check(ports, args), 1);
  assert.deepEqual(dkCalls, []);
  assert.deepEqual({ ...report.delivery }, { managed: false, configuredBy: [], check: null });
  assert.deepEqual(
    report.problems.map(({ code }: { code: string }) => code),
    ["work-files-missing"],
  );

  // check reads no Coordination Kit store, so a stale wake server or an unreadable store is not
  // its problem.
  state.problems = [];
  state.warnings = [];
  state.coordination = {
    store: { status: "unavailable", reason: "store-unreadable" },
    staleServers: [{ session: "example-ops", crew: "example/ops" }],
  };
  assert.equal(check(ports, args), 0);
  assert.deepEqual(report.problems, []);
  assert.equal(
    ck.calls.some(({ args: ckArgs }) => ckArgs[0] === "status"),
    false,
  );
});
