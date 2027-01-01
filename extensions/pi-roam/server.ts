// The server facet: the wake relay, and the private socket for a session launcher.
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveSelections } from "@earendil-works/pi-roam/v1/server";

import { serveRelay } from "./relay.ts";
import { Agents, Projects, serveSocket, Sessions } from "./socket.ts";

export default defineFacet((host) => {
  serveSelections(host, [Agents, Projects, Sessions]);
  serveRelay(host);
  serveSocket(host);
});
