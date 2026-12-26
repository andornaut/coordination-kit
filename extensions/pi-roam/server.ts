// The server facet: root metadata, the wake relay, and the private socket for a session launcher.
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveSelections, thingServer } from "@earendil-works/pi-roam/v1/server";

import {
  CoordinationRootKind,
  CoordinationRootValue,
  sameCoordinationRootModel,
  validateCoordinationRoot,
  validateCoordinationRootShape,
} from "./contract.ts";
import { serveRelay } from "./relay.ts";
import { Agents, Projects, serveSocket } from "./socket.ts";

export default defineFacet((host) => {
  thingServer(host, CoordinationRootKind, {
    implement: ({ self, thing }) => {
      const stored = CoordinationRootValue.at(self, thing);
      const current = self.derive([stored.value], ([value]) =>
        validateCoordinationRootShape(value),
      );
      return {
        markEnabled: async ({ model }, ctx) => {
          const before = validateCoordinationRoot(stored.value.value);
          if (before.model === null) {
            throw new Error("Coordination Kit root creation is not pending");
          }
          await stored.update((value) => {
            // No I/O belongs in this callback. The root was validated above;
            // only the expected-model check and clear happen in the transaction.
            if (!sameCoordinationRootModel(value.model, model)) {
              throw new Error("Coordination Kit root model does not match the pending model");
            }
            return { ...value, model: null };
          }, ctx);
          return null;
        },
        model: () => self.derive([current], ([value]) => value.model),
        workspaceRoot: () => self.derive([current], ([value]) => value.workspaceRoot),
      };
    },
    making: async ({ input, thing }, ctx) => {
      const value = validateCoordinationRoot(input);
      if (value.model === null) {
        throw new Error("Coordination Kit root creation needs a model");
      }
      await CoordinationRootValue.start(thing, value, ctx);
    },
    values: [CoordinationRootValue],
  });
  serveSelections(host, [Agents, Projects]);
  serveRelay(host);
  serveSocket(host);
});
