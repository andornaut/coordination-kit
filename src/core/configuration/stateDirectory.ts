// Every Coordination Kit record lives under the state directory `.coordination-kit/`.
import type { Layout } from "./layout.ts";

/** The state directory. */
export function stateDirectory(layout: Pick<Layout, "varDir">): string {
  return layout.varDir;
}
