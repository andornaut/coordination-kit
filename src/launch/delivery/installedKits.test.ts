import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { installKit } from "../testing/installedKit.ts";
import { emptyRoot } from "../testing/workspace.ts";
import {
  coordinationCli,
  deliveryCli,
  deliveryKitProblem,
  type InstalledCli,
  installedCli,
  installedMessaging,
  kitCommands,
} from "./installedKits.ts";

const codeOf = (found: InstalledCli) => ("code" in found ? found.code : null);

test("messaging discovers stable Coordination Kit CLIs in the declared peer range", (t) => {
  const root = emptyRoot(t);
  for (const version of ["32.2.0", "32.7.2", "34.0.0"]) {
    const cli = installKit(root, "coordination-kit", version);
    assert.deepEqual(installedMessaging(root), { cli });
  }
  for (const version of ["32.1.9", "32.2.0-rc.1", "032.2.0", "32"]) {
    installKit(root, "coordination-kit", version);
    assert.deepEqual(installedMessaging(root), {
      code: "kit-unsupported",
      reason:
        "Workspace Coordination Kit CLI missing or incompatible " +
        "(stable peer range >=32.2.0, interface 4)",
    });
  }
  installKit(root, "coordination-kit", "33.0.0", 5);
  assert.equal(codeOf(installedMessaging(root)), "kit-unsupported");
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

test("a Delivery Kit is missing, unreadable or outside the accepted versions", (t) => {
  const root = emptyRoot(t);
  assert.equal(deliveryKitProblem(root, []), null);
  assert.equal(deliveryKitProblem(root, ["delivery-kit.json"])?.code, "kit-missing");
  for (const [version, code] of [
    ["30.2.0", "kit-unsupported"],
    ["31.0.0", undefined],
    ["32.9.1", undefined],
    ["32.0.0-rc.1", "kit-unsupported"],
    ["33.0.0", "kit-unsupported"],
  ] as const) {
    installKit(root, "delivery-kit", version);
    assert.equal(deliveryKitProblem(root, [])?.code, code, version);
  }
  const metadata = join(root, "node_modules/@andornaut/delivery-kit/package.json");
  writeFileSync(metadata, "{");
  assert.match(deliveryKitProblem(root, [])!.message, /package\.json: invalid JSON: /);
  assert.equal(codeOf(installedCli(root, deliveryCli)), "kit-unreadable");
  writeFileSync(metadata, JSON.stringify({ name: "other", version: "31.0.0" }));
  assert.deepEqual(deliveryKitProblem(root, []), {
    code: "kit-unreadable",
    message:
      `install unreadable: ${metadata}: ` +
      "not @andornaut/delivery-kit package metadata with a version",
    subject: "delivery-kit",
  });
});

test("the installed kits give one line each with their exact command", (t) => {
  const root = emptyRoot(t);
  const cli = installKit(root);
  const delivery = installKit(root, "delivery-kit");
  const coordination = `Coordination Kit, messages, questions and work items: node '${cli}' --root '${root}' help`;
  assert.deepEqual(kitCommands(root, false), [coordination]);
  assert.deepEqual(kitCommands(root, true), [
    coordination,
    `Delivery Kit, for delivery: node '${delivery}' --root '${root}' help`,
  ]);
});
