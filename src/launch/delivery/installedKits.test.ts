import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { test } from "vitest";

import { installKit } from "../testing/installedKit.ts";
import { emptyRoot } from "../testing/workspace.ts";
import {
  deliveryCli,
  deliveryKitProblem,
  type InstalledCli,
  installedCli,
} from "./installedKits.ts";

const codeOf = (found: InstalledCli) => ("code" in found ? found.code : null);

test("a Delivery Kit is missing, unreadable or outside the accepted versions", (t) => {
  const root = emptyRoot(t);
  assert.equal(deliveryKitProblem(root)?.code, "kit-missing");
  for (const [version, code] of [
    ["0.32.2", "kit-unsupported"],
    ["0.33.0", undefined],
    ["0.33.9", undefined],
    ["0.33.0-rc.1", "kit-unsupported"],
    ["0.34.0", undefined],
    ["0.35.0", undefined],
    ["0.36.0", "kit-unsupported"],
  ] as const) {
    installKit(root, "delivery-kit", version);
    assert.equal(deliveryKitProblem(root)?.code, code, version);
  }
  const metadata = join(root, "node_modules/@andornaut/delivery-kit/package.json");
  writeFileSync(metadata, "{");
  assert.match(deliveryKitProblem(root)!.message, /package\.json: invalid JSON: /);
  assert.equal(codeOf(installedCli(root, deliveryCli)), "kit-unreadable");
  writeFileSync(metadata, JSON.stringify({ name: "other", version: "31.0.0" }));
  assert.deepEqual(deliveryKitProblem(root), {
    code: "kit-unreadable",
    message:
      `install unreadable: ${metadata}: ` +
      "not @andornaut/delivery-kit package metadata with a version",
    subject: "delivery-kit",
  });
});
