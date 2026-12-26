// Copy the files a check sees into a snapshot folder: Git's tracked and untracked list, without
// Git metadata. It runs on the host as the invoking user and uses only node: builtins plus git.
// Usage: check-source.ts DESTINATION
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { isMain } from "./run.ts";

const CREDENTIAL_SHAPED = /\/(\.env|\.env\..*|\.ssh|\.private)\//;

/**
 * The files a check sees: Git's tracked and untracked list. Paths a worktree deletes are left out,
 * so a copy of the list matches the fingerprinted tree.
 */
function sourceList(root: string): string[] {
  if (!existsSync(join(root, ".git"))) {
    throw new Error(`${root} is not a Git checkout; run the checks from one`);
  }
  const listed = spawnSync(
    "git",
    ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z"],
    { maxBuffer: 1 << 30 },
  );
  if (listed.status !== 0) {
    throw new Error(`git ls-files failed: ${listed.stderr.toString("utf8").trim()}`);
  }
  return listed.stdout
    .toString("utf8")
    .split("\0")
    .filter((name) => name !== "" && lstatSync(resolve(root, name), { throwIfNoEntry: false }));
}

export function copyCheckSource(root: string, destination: string): void {
  const checkout = realpathSync(root);
  const names = sourceList(checkout);
  if (names.some((name) => CREDENTIAL_SHAPED.test(`/${name}/`))) {
    throw new Error("refusing a credential-shaped path in the source snapshot");
  }
  for (const name of names) {
    const source = resolve(checkout, name);
    const parent = dirname(source);
    // A working-tree symlink can replace a directory that still has tracked index entries.
    if (realpathSync(parent) !== parent) {
      continue;
    }
    const stats = lstatSync(source);
    if (!stats.isFile() && !stats.isSymbolicLink()) {
      continue;
    }
    const target = resolve(destination, name);
    mkdirSync(dirname(target), { recursive: true });
    if (stats.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target);
    } else {
      copyFileSync(source, target);
    }
  }
}

if (isMain(import.meta.url)) {
  const destination = process.argv[2];
  if (destination === undefined) {
    throw new Error("check-source requires a destination");
  }
  copyCheckSource(process.cwd(), destination);
}
