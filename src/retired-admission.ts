import { lstatSync } from "node:fs";
import { join } from "node:path";

const admissionPins = [
  "app-coordinator-admission.json",
  "workspace-kit-admission.json",
  "delivery-kit-admission.json",
];

export function assertOrdinaryWorkspace(root: string): void {
  const directory = join(root, ".coordination-kit");
  for (const pin of admissionPins) {
    if (lstatSync(join(directory, pin), { throwIfNoEntry: false })) {
      throw new Error(
        `Retired admission pin .coordination-kit/${pin} requires a qualified offline migration`,
      );
    }
  }
}
