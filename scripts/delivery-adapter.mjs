#!/usr/bin/env node
// Preserve the adapter path held by existing residents during kit updates.
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertOrdinaryWorkspace } from "./retired-admission.mjs";

function coordinatorRoot(root) {
  if (!root || !isAbsolute(root))
    throw new Error("--root must name an absolute coordinator workspace");
  return realpathSync(root);
}

if (import.meta.main) {
  try {
    const [, , rootFlag, root] = process.argv;
    const workspace = coordinatorRoot(rootFlag === "--root" ? root : null);
    assertOrdinaryWorkspace(workspace);
    const packageRoot = realpathSync(
      join(workspace, "node_modules/@andornaut/delivery-kit"),
    );
    await import(
      pathToFileURL(join(packageRoot, "adapters/coordination-kit.mjs"))
    );
  } catch (error) {
    process.stderr.write(`delivery-adapter: ${error.message}\n`);
    process.exitCode = 1;
  }
}
