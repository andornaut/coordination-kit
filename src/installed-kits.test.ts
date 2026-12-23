import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, type TestContext } from "vitest";

import {
  coordinationCli,
  deliveryCli,
  installedCli,
  installedMessaging,
  kitCommands,
  kitProblems,
  kitVersionLine,
  kitVersions,
} from "./installed-kits.ts";
import { installKit } from "./testing/installed-kit.ts";

function workspace(test: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workspace-kit-session-"));
  test.onTestFinished(() => rmSync(root, { recursive: true }));
  const coordinationDir = join(root, ".coordination-kit");
  return { root, coordinationDir, stateDir: join(root, ".workspace-kit") };
}

test("messaging discovers stable Coordination Kit CLIs in the declared peer range", (t) => {
  const layout = workspace(t);
  for (const version of ["30.0.0", "30.7.2", "32.0.0"]) {
    const cli = installKit(layout.root, "coordination-kit", version);
    assert.deepEqual(installedMessaging(layout.root), {
      status: "available",
      cli,
      version,
    });
  }
  for (const version of ["29.0.1", "30.0.0-rc.1", "030.0.0", "30"]) {
    installKit(layout.root, "coordination-kit", version);
    const messaging = installedMessaging(layout.root);
    assert.equal(messaging.status, "missing");
    assert.match(String(messaging.reason), /stable peer range >=30\.0\.0, interface 3/);
  }
  installKit(layout.root, "coordination-kit", "31.0.0", 4);
  assert.equal(installedMessaging(layout.root).status, "missing");
  assert.deepEqual(
    kitProblems(kitVersions(layout.root), []).filter(({ code }) => code === "kit-unsupported")
      .length,
    1,
  );
  // The lookup applies the whole peer range, not only its major versions.
  const floor = { ...coordinationCli, range: ">=24.4.0 <25.0.0" };
  for (const [version, status] of [
    ["24.3.9", "missing"],
    ["24.4.0", "available"],
    ["24.4.2", "available"],
  ]) {
    installKit(layout.root, "coordination-kit", version);
    assert.equal(installedCli(layout.root, floor).status, status, version);
  }
});

test("an install whose package.json exists but cannot be read is unreadable, not missing", (t) => {
  const { root } = workspace(t);
  const missing = kitVersions(root);
  assert.deepEqual(missing.unreadable, {});
  assert.equal(installedMessaging(root).status, "missing");

  installKit(root);
  const metadata = join(root, "node_modules/@andornaut/coordination-kit/package.json");
  writeFileSync(metadata, "{");
  // A directory in place of package.json cannot be read as a file.
  mkdirSync(join(root, "node_modules/@andornaut/delivery-kit/package.json"), { recursive: true });
  const kits = kitVersions(root);
  assert.equal(kits.installed.coordinationKit, null);
  assert.equal(kits.installed.deliveryKit, null);
  assert.match(String(kits.unreadable.coordinationKit), /package\.json: invalid JSON: /);
  assert.equal(
    kits.unreadable.deliveryKit,
    `${join(root, "node_modules/@andornaut/delivery-kit/package.json")}: EISDIR`,
  );
  assert.equal(kits.unreadable.workspaceKit, undefined);
  assert.deepEqual(kitProblems(kits, []), [
    {
      code: "kit-missing",
      message: "not installed at the workspace root",
      subject: "workspace-kit",
    },
    {
      code: "kit-unreadable",
      message: `install unreadable: ${kits.unreadable.coordinationKit}`,
      subject: "coordination-kit",
    },
    {
      code: "kit-unreadable",
      message: `install unreadable: ${kits.unreadable.deliveryKit}`,
      subject: "delivery-kit",
    },
  ]);
  assert.deepEqual(installedMessaging(root), {
    status: "unreadable",
    code: "kit-unreadable",
    reason: `Workspace Coordination Kit install unreadable: ${kits.unreadable.coordinationKit}`,
  });
  assert.equal(installedCli(root, deliveryCli).status, "unreadable");

  writeFileSync(metadata, JSON.stringify({ name: "other", version: "20.3.2" }));
  assert.equal(
    kitVersions(root).unreadable.coordinationKit,
    `${metadata}: not @andornaut/coordination-kit package metadata with a version`,
  );
});

test("the installed kits give one line each with their exact command", (t) => {
  const { root } = workspace(t);
  const cli = installKit(root);
  const shipping = installKit(root, "delivery-kit");
  const coordination = `Coordination Kit, messages, questions and work items: node '${cli}' --root '${root}' help`;
  assert.deepEqual(kitCommands(root, false), [coordination]);
  assert.equal(kitVersionLine(root, false), "Coordination Kit 30.0.0");
  assert.deepEqual(kitCommands(root, true), [
    coordination,
    `Delivery Kit, shipping: node '${shipping}' --root '${root}' help`,
  ]);
  assert.equal(kitVersionLine(root, true), "Coordination Kit 30.0.0, Delivery Kit 30.0.0");
});
