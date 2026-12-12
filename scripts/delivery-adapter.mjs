#!/usr/bin/env node
// Preserve the adapter path held by existing residents during kit updates.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { withCoordinatorAdmission } from "./role-admission.mjs";

let residentRunning = false;

function coordinatorRoot(root) {
  if (!root || !isAbsolute(root))
    throw new Error("--root must name an absolute coordinator workspace");
  return realpathSync(root);
}

function installedPackage(workspace) {
  return realpathSync(join(workspace, "node_modules/@andornaut/delivery-kit"));
}

async function withSelectedDeliveryKit(root, owner, run) {
  const workspace = coordinatorRoot(root);
  return withCoordinatorAdmission(workspace, async (enrolled, coordinator) => {
    if (!enrolled || !owner)
      throw new Error(
        "Selected delivery requires App Coordinator admission and an owner provider",
      );
    if (owner.input?.cutover?.root !== workspace)
      throw new Error("Selected delivery owner workspace mismatch");
    const file = join(
      workspace,
      ".coordination-kit",
      "delivery-kit-admission.json",
    );
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || realpathSync(file) !== file)
      throw new Error("Invalid selected Delivery Kit admission pin file");
    const delivery = JSON.parse(readFileSync(file, "utf8"));
    for (const field of ["directory", "epoch", "openSha256"])
      if (delivery?.[field] !== coordinator[field])
        throw new Error(`Selected delivery owner ${field} mismatch`);
    const packageRoot = installedPackage(workspace);
    const kit = await import(
      pathToFileURL(join(packageRoot, "dist/role-admission.js"))
    );
    return run(kit, workspace, packageRoot);
  });
}

/** The trusted owner supplies current custody and independent CK pins in-process. */
export async function runSelectedDeliveryAdapter(root, owner, argv, reply) {
  return withSelectedDeliveryKit(root, owner, (kit, workspace, packageRoot) =>
    kit.runDeliverySuccessor(workspace, packageRoot, owner, argv, reply),
  );
}

/** Entry for the dedicated process already owned by each app's runner. */
export async function runSelectedAppResident(root, owner, options) {
  return withSelectedDeliveryKit(
    root,
    owner,
    async (kit, workspace, packageRoot) => {
      if (typeof kit.runSelectedDeliveryResident !== "function")
        throw new Error(
          "Installed Delivery Kit lacks the selected resident entry",
        );
      if (residentRunning)
        throw new Error("A selected app resident already owns this process");
      residentRunning = true;
      try {
        return await kit.runSelectedDeliveryResident(
          workspace,
          packageRoot,
          owner,
          options,
        );
      } finally {
        residentRunning = false;
      }
    },
  );
}

if (import.meta.main) {
  try {
    const [, , rootFlag, root, command] = process.argv;
    const workspace = coordinatorRoot(rootFlag === "--root" ? root : null);
    await withCoordinatorAdmission(workspace, async (enrolled) => {
      if (enrolled && command !== "workspace")
        throw new Error(
          "Selected delivery requires an in-process owner provider",
        );
      return import(
        pathToFileURL(
          join(installedPackage(workspace), "adapters/coordination-kit.mjs"),
        )
      );
    });
  } catch (error) {
    process.stderr.write(`delivery-adapter: ${error.message}\n`);
    process.exitCode = 1;
  }
}
