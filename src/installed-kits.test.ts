import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import {
  coordinationCli,
  deliveryCli,
  type InstalledCli,
  installedCli,
  installedMessaging,
  kitCommands,
  kitProblems,
  kitVersionLine,
  kitVersions,
} from "./installed-kits.ts";
import { installKit } from "./testing/installed-kit.ts";
import { emptyRoot } from "./testing/workspace.ts";

const codeOf = (found: InstalledCli) => ("code" in found ? found.code : null);

test("messaging discovers stable Coordination Kit CLIs in the declared peer range", (t) => {
  const root = emptyRoot(t);
  for (const version of ["32.0.0", "32.7.2", "34.0.0"]) {
    const cli = installKit(root, "coordination-kit", version);
    assert.deepEqual(installedMessaging(root), { cli });
  }
  for (const version of ["31.0.1", "32.0.0-rc.1", "032.0.0", "32"]) {
    installKit(root, "coordination-kit", version);
    assert.deepEqual(installedMessaging(root), {
      code: "kit-unsupported",
      reason:
        "Workspace Coordination Kit CLI missing or incompatible " +
        "(stable peer range >=32.0.0, interface 4)",
    });
  }
  installKit(root, "coordination-kit", "33.0.0", 5);
  assert.equal(codeOf(installedMessaging(root)), "kit-unsupported");
  assert.deepEqual(
    kitProblems(kitVersions(root), []).filter(({ code }) => code === "kit-unsupported").length,
    1,
  );
  // The lookup applies the whole peer range, not only its major versions.
  const floor = { ...coordinationCli, range: ">=24.4.0 <25.0.0" };
  for (const [version, code] of [
    ["24.3.9", "kit-unsupported"],
    ["24.4.0", null],
    ["24.4.2", null],
  ] as const) {
    installKit(root, "coordination-kit", version);
    assert.equal(codeOf(installedCli(root, floor)), code, version);
  }
});

test("an install whose package.json exists but cannot be read is unreadable, not missing", (t) => {
  const root = emptyRoot(t);
  const missing = kitVersions(root);
  assert.deepEqual(missing.unreadable, {});
  assert.equal(codeOf(installedMessaging(root)), "kit-missing");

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
    code: "kit-unreadable",
    reason: `Workspace Coordination Kit install unreadable: ${kits.unreadable.coordinationKit}`,
  });
  assert.equal(codeOf(installedCli(root, deliveryCli)), "kit-unreadable");

  writeFileSync(metadata, JSON.stringify({ name: "other", version: "20.3.2" }));
  assert.equal(
    kitVersions(root).unreadable.coordinationKit,
    `${metadata}: not @andornaut/coordination-kit package metadata with a version`,
  );
});

test("the installed kits give one line each with their exact command", (t) => {
  const root = emptyRoot(t);
  const cli = installKit(root);
  const shipping = installKit(root, "delivery-kit");
  const coordination = `Coordination Kit, messages, questions and work items: node '${cli}' --root '${root}' help`;
  assert.deepEqual(kitCommands(root, false), [coordination]);
  assert.equal(kitVersionLine(root, false), "Coordination Kit 32.0.0");
  assert.deepEqual(kitCommands(root, true), [
    coordination,
    `Delivery Kit, shipping: node '${shipping}' --root '${root}' help`,
  ]);
  assert.equal(kitVersionLine(root, true), "Coordination Kit 32.0.0, Delivery Kit 30.0.0");
});
