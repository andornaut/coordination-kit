// The server facet: the wake relay, and the private socket for a session launcher.
import { defineFacet } from "@earendil-works/pi-roam/v1";

import { packageFolder, serveRelay } from "./relay.ts";
import { resolveRoot } from "./root.ts";
import { serveSocket } from "./socket.ts";

export default defineFacet((host) => {
  serveRelay(host);
  serveSocket(host, () => {
    const found = resolveRoot(packageFolder(), process.env);
    return "root" in found ? found.root : null;
  });
});
