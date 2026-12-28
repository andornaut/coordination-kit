// Whose workspace a folder is. A workspace says which copy of the kit runs, so whoever writes there
// runs code.
import { lstatSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_FILE_NAME } from "./layout.ts";

/** The first of `folder` and its entries `names` that another user owns, or null. */
export function foreignPath(folder: string, ...names: readonly string[]): string | null {
  const user = process.getuid?.();
  const paths = [folder, ...names.map((name) => join(folder, name))];
  return (
    paths.find((path) => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      return user !== undefined && entry !== undefined && entry.uid !== user;
    }) ?? null
  );
}

/** The part of the workspace at `root` that another user owns, or null. */
export const foreignPart = (root: string): string | null =>
  foreignPath(root, CONFIG_FILE_NAME, "node_modules");
