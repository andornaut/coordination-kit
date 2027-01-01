// `workspace move` with a stand-in for Delivery Kit that follows its contract: during its call it asks the
// built CLI at the new root about the workspace there, while the move holds its locks.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import { bare, CLI, execute } from "../lib/adapter.ts";
import { workspaces } from "../lib/cases.ts";
import { KIT_ROOT } from "../lib/workspace.ts";

const workspace = workspaces();

const DELIVERY = `
const { execFileSync } = require("node:child_process");
const { existsSync, realpathSync, renameSync } = require("node:fs");
const [to, , from, dryRun] = process.argv.slice(6);
const refuse = (error, reason) => {
  console.error(JSON.stringify({ error, reason, workspace: from }));
  process.exit(3);
};
const moved = existsSync(from + "/.delivery-kit");
if (dryRun === undefined) {
  const cli = to + "/node_modules/@andornaut/coordination-kit/dist/cli.js";
  // Far less than any lock is waited for.
  const ask = (...words) =>
    JSON.parse(execFileSync(process.execPath, [cli, "--workspace", to, ...words, "--format", "json"], { timeout: 8000 }));
  if (ask("--version").interface !== 6) refuse("kit-unsupported", "interface");
  const { earlierRoots, workspace } = ask("session", "list");
  if (workspace !== to || !earlierRoots.includes(from)) refuse("workspace-unrelated", "not from there");
  if (existsSync(from + "/refuse")) refuse("runner-active", "a runner holds the lock");
  if (moved) renameSync(from + "/.delivery-kit", to + "/.delivery-kit");
}
console.log(JSON.stringify({ schema: 1, from, workspace: to, moved, dryRun: dryRun !== undefined, warnings: [] }));
`;

it("answers Delivery Kit while a move, and its repeat, hold their locks", async () => {
  const ws = workspace();
  const old = realpathSync(ws.coordinator);
  const to = join(realpathSync(ws.root), "new");
  const modules = join(old, "node_modules/@andornaut");
  const kit = join(modules, "coordination-kit");
  cpSync(dirname(CLI), join(kit, "dist"), { recursive: true });
  cpSync(join(KIT_ROOT, "package.json"), join(kit, "package.json"));
  mkdirSync(join(modules, "delivery-kit"));
  writeFileSync(join(modules, "delivery-kit/cli.js"), DELIVERY);
  const name = "@andornaut/delivery-kit";
  const metadata = { bin: { "delivery-kit": "cli.js" }, name, version: "0.38.0" };
  writeFileSync(join(modules, "delivery-kit/package.json"), JSON.stringify(metadata));
  const pins = { "@andornaut/coordination-kit": "0.50.0", [name]: "0.38.0" };
  writeFileSync(join(old, "package.json"), JSON.stringify({ devDependencies: pins }));
  writeFileSync(join(old, ".gitignore"), "/.*-kit/\n/node_modules/\n");
  mkdirSync(join(old, ".delivery-kit"));
  // The copies come from the old root instead of the network.
  const npm = join(ws.fakeBin, "npm");
  writeFileSync(npm, `#!/bin/sh\ncp -R '${join(old, "node_modules")}' .\n`);
  chmodSync(npm, 0o755);
  rmSync(join(ws.fakeBin, "git"));
  // Some projects of this workspace have no checkout, which stops neither kit.
  const run = async () =>
    execute(bare(ws, ["--workspace", old, "--format=json", "workspace", "move", to]));

  expect((await execute(bare(ws, ["init"]))).code).toBe(0);
  writeFileSync(join(old, "refuse"), "");
  const refused = await run();
  expect(refused.stderr).toContain("a runner holds the lock (runner-active)");
  expect(JSON.parse(refused.stderr.trimEnd().split("\n").at(-1)!).error).toBe("move-pending");
  rmSync(join(old, "refuse"));

  const moved = await run();
  expect(moved.code, moved.stderr).toBe(0);
  expect(JSON.parse(moved.stdout)).toMatchObject({ deliveryState: "moved", resumed: true });
  expect([old, to].map((root) => existsSync(join(root, ".delivery-kit")))).toEqual([false, true]);
}, 60_000);
