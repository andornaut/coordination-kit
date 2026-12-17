// The optional `events` source in coordination-kit.json: where the runner's bus is and which
// roles receive its events. When present it replaces delivery-kit.json reports routing.
import { posix } from "node:path";

import { checkArray, checkName, checkObject, checkRelativePath, type Issues } from "../validate.ts";

/** A role key: `<app>/<role>` or a shared role name. */
export const ROLE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}(?:\/[a-z0-9][a-z0-9-]{0,63})?$/;

export interface EventSource {
  /** The runner's bus directory, relative to the checkout root. */
  readonly path: string;
  /** The role key that receives the app's events and, as route host, its scheduled reviews. */
  readonly recipient: string;
  readonly workerParents: readonly string[];
}

function checkBusPath(issues: Issues, at: string, value: unknown): void {
  if (!checkRelativePath(issues, at, value)) {
    return;
  }
  const normalized = posix.normalize(value);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    issues.add(at, "must name a directory inside the checkout");
  }
}

/** Validate `value` at `at` when present. All three fields are required together. */
export function checkEventSource(issues: Issues, at: string, value: unknown): void {
  if (value === undefined) {
    return;
  }
  if (!checkObject(issues, at, { required: ["path", "recipient", "workerParents"] }, value)) {
    return;
  }
  checkBusPath(issues, `${at}/path`, value.path);
  checkName(issues, `${at}/recipient`, ROLE_KEY_PATTERN, value.recipient);
  if (checkArray(issues, `${at}/workerParents`, { unique: true }, value.workerParents)) {
    value.workerParents.forEach((role, index) =>
      checkName(issues, `${at}/workerParents/${index}`, ROLE_KEY_PATTERN, role),
    );
  }
}
