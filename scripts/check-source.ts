import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

import { isMain } from "./check.ts";
import { requireSourcePaths, sourceList } from "./guards.ts";

export function copyCheckSource(root: string, destination: string): void {
  const checkout = realpathSync(root);
  const names = sourceList(checkout);
  requireSourcePaths(names);
  for (const name of names) {
    const source = resolve(checkout, name);
    const parent = dirname(source);
    // A working-tree symlink can replace a directory that still has tracked index entries.
    if (realpathSync(parent) !== parent) continue;
    const stats = lstatSync(source);
    if (!stats.isFile() && !stats.isSymbolicLink()) continue;
    const target = resolve(destination, name);
    mkdirSync(dirname(target), { recursive: true });
    if (stats.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
    else copyFileSync(source, target);
  }
}

if (isMain(import.meta.url)) {
  const destination = process.argv[2];
  if (destination === undefined) throw new Error("check-source requires a destination");
  copyCheckSource(process.cwd(), destination);
}
