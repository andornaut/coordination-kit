// The worker facet: each command of a session's bash tool exports PI_ROAM_SESSION_ID, the session's
// ID, which Coordination Kit reads to identify the session. Pi Roam sets no such variable itself.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, hook, ToolTask, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

import { coordinationKitPlugin } from "./plugin.ts";

export default defineFacet((host) => {
  contribute(host, coordinationKitPlugin.id("identity"), (self) => {
    const { session } = self.registry(WorkerRuntime).value;
    self.contribute(HarnessPlugins, [
      defineExtension({
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call) =>
              call.name === "bash"
                ? {
                    arguments: {
                      ...call.arguments,
                      command: `export PI_ROAM_SESSION_ID=${session}\n${String(call.arguments.command)}`,
                    },
                  }
                : undefined,
          }),
        ],
        name: coordinationKitPlugin.id("identity"),
      }),
    ]);
  });
});
