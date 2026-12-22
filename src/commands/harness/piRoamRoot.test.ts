import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { resolveRoot, ROOT_VARIABLE } from "../../../extensions/pi-roam/root.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";

it("takes the Pi Roam plugin's root from its variable, else from the package's node_modules", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-root-");
  const root = join(base, "root");
  const pkg = join(root, "node_modules", "@andornaut", "coordination-kit");
  const elsewhere = join(base, "kit", "node_modules", "@andornaut", "coordination-kit");
  const other = join(base, "other");
  for (const folder of [pkg, elsewhere, other]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(join(root, "coordination-kit.json"), "{}\n");
  writeFileSync(join(other, "coordination-kit.json"), "{}\n");
  const set = (value: string) => ({ [ROOT_VARIABLE]: value });
  expect(resolveRoot(pkg, {})).toEqual({ root });
  expect(resolveRoot(pkg, set(""))).toEqual({ root });
  expect(resolveRoot(elsewhere, {})).toEqual({
    reason: `no coordination-kit.json beside the node_modules that holds ${elsewhere}`,
  });
  expect(resolveRoot(elsewhere, set(`${other}/`))).toEqual({ root: other });
  // An invalid value never falls back to the package's root.
  expect(resolveRoot(pkg, set("other"))).toEqual({
    reason: `${ROOT_VARIABLE} other is not an absolute path`,
  });
  expect(resolveRoot(pkg, set(base))).toEqual({
    reason: `${ROOT_VARIABLE} ${base} holds no coordination-kit.json`,
  });
});
