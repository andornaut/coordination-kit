// Every Coordination Kit record lives under the state directory `.coordination-kit/`. Releases
// before 20 could keep wake, channel and review files in an external state root named by the
// pointer `work-protocol.json`; those records must be moved into the state directory and the
// pointer deleted before the store opens.
import { lstatSync } from "node:fs";
import { join } from "node:path";

import type { Layout } from "./layout.ts";

/** The pre-20 pointer to an external state root. */
export const STATE_POINTER = "work-protocol.json";

/** A pre-20 pointer to an external state root: refused rather than read. */
export class StateRootError extends Error {
  readonly code = "external-state-root";
  readonly reason =
    "move the external state root's records into .coordination-kit/ and delete " +
    `${STATE_POINTER}; see Clear an external state root in the operations guide`;

  constructor() {
    super("external-state-root");
    this.name = "StateRootError";
  }
}

/** The state directory, refusing a pre-20 pointer to an external state root. */
export function stateDirectory(layout: Pick<Layout, "varDir">): string {
  if (lstatSync(join(layout.varDir, STATE_POINTER), { throwIfNoEntry: false }) !== undefined) {
    throw new StateRootError();
  }
  return layout.varDir;
}
