// The worker facet: what the server asks of it, and PI_ROAM_SESSION_ID, the session's ID, by which Coordination Kit
// identifies the session.
// Pi Roam sets no such variable itself. A worker process serves one session and its subagents, so every
// program that it starts gets the variable from its environment, as the shell of a Vibe that runs the model.
// A command of the bash tool can run in another process than the worker, so it exports the variable itself.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension, hook, ToolTask, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";

import { coordinationKitPlugin } from "./plugin.ts";
import { reviewExtension, serveSession } from "./reviewer.ts";

export default defineFacet((host) => {
  serveSession(host);
  contribute(host, coordinationKitPlugin.id("identity"), (self) => {
    const { session } = self.registry(WorkerRuntime).value;
    process.env.PI_ROAM_SESSION_ID = session;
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
      reviewExtension,
    ]);
  });
});
