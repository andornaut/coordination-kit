// The server facet: the wake relay. Workspace Kit's private socket, for creating, naming,
// prompting, listing and archiving sessions, goes in socket.ts and is served from here.
import { defineFacet } from "@earendil-works/pi-roam/v1";

import { serveRelay } from "./relay.ts";

export default defineFacet((host) => {
  serveRelay(host);
});
