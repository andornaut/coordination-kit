// The server facet: the wake relay, and Workspace Kit's private socket.
import { defineFacet } from "@earendil-works/pi-roam/v1";

import { packageFolder, rootOf, serveRelay } from "./relay.ts";
import { serveSocket } from "./socket.ts";

export default defineFacet((host) => {
  serveRelay(host);
  serveSocket(host, () => rootOf(packageFolder()));
});
