// Runs before each file of unit tests, so that none reads the user's own configuration, records a
// workspace in the user's state or asks the user's wake service. A stand-in for the service answers.
import { createServer } from "node:net";
import { join } from "node:path";

import { scratchDirectory } from "./testFixtures.ts";

process.env.XDG_CONFIG_HOME = scratchDirectory("user-config-");
process.env.XDG_STATE_HOME = scratchDirectory("user-state-");
process.env.COORDINATION_KIT_SERVICE_SOCKET = join(scratchDirectory("service-"), "s.sock");

const service = createServer((socket) => {
  socket.on("error", () => undefined);
  socket.on("data", () =>
    socket.write('{"pid":1,"startedAt":"2026-01-01T00:00:00.000Z","subscriptions":0}\n'),
  );
  socket.write('{"protocols":[1],"service":"coordination-kit","version":"0.0.0"}\n');
});
service.unref();
await new Promise<void>((done) => {
  service.listen(process.env.COORDINATION_KIT_SERVICE_SOCKET, done);
});
