import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { hasSession, rootCli, workspaceRoot } from "../../../extensions/pi-roam/root.ts";
import { writeLink } from "../../core/configuration/workspaceLink.ts";
import { scratchDirectory } from "../../core/testFixtures.ts";

it("finds the workspace of each Pi Roam session from the session's folder", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-root-");
  const [one, two, project] = ["one", "two", "project"].map((name) => join(base, name));
  for (const folder of [join(one!, "ada"), two!, join(project!, "src")]) {
    mkdirSync(folder, { recursive: true });
  }
  writeFileSync(join(one!, "coordination-kit.json"), "{}\n");
  writeFileSync(join(two!, "coordination-kit.json"), "{}\n");
  writeLink(project!, two!);
  expect(workspaceRoot(join(one!, "ada"))).toBe(one);
  expect(workspaceRoot(join(project!, "src"))).toBe(two);
  expect(workspaceRoot(base)).toBeNull();
  // A root that disappeared, and a link that cannot be read.
  rmSync(join(two!, "coordination-kit.json"));
  expect(workspaceRoot(project!)).toBeNull();
  writeFileSync(join(project!, ".coordination-kit", "workspace.json"), "{");
  expect(workspaceRoot(project!)).toBeNull();
});

it("trusts a root only when its own registry has a session of the server", () => {
  const base = scratchDirectory("coordination-kit-pi-roam-registry-");
  const [root, planted] = [join(base, "root"), join(base, "planted")];
  const session = "10000000-0000-4000-8000-000000000001";
  const other = "10000000-0000-4000-8000-000000000002";
  for (const folder of [root, planted]) {
    mkdirSync(join(folder, ".coordination-kit"), { recursive: true });
  }
  const file = join(root, ".coordination-kit", "registry.json");
  expect(hasSession(root, [session])).toBe(false);
  writeFileSync(file, JSON.stringify({ conversation: session }));
  expect(hasSession(root, [other, session])).toBe(true);
  expect(hasSession(root, [other])).toBe(false);
  expect(hasSession(root, [])).toBe(false);
  symlinkSync(file, join(planted, ".coordination-kit", "registry.json"));
  expect(hasSession(planted, [session])).toBe(false);
});

it("relays with the CLI installed in the root, else with the plugin's own", () => {
  const root = scratchDirectory("coordination-kit-pi-roam-cli-");
  expect(rootCli(root, "/kit")).toBe("/kit/dist/cli.js");
  const dist = join(root, "node_modules", "@andornaut", "coordination-kit", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "cli.js"), "");
  expect(rootCli(root, "/kit")).toBe(join(dist, "cli.js"));
});
