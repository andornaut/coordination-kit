// The maker of every name the Coordination Kit plugin declares, and the names that its facets share.
import {
  bool,
  method,
  obj,
  plugin,
  Session,
  SessionId,
  str,
  unknown,
} from "@earendil-works/pi-roam/v1";

export const coordinationKitPlugin = plugin("andornaut.coordination-kit");

/**
 * What the worker of SESSION does for the server: `report` asks the session's model once with PROMPT for an
 * answer in the form of SCHEMA, and `asks` is whether a request of the session's tools waits for the user.
 */
export const SessionWorker = coordinationKitPlugin.remote("session-worker", {
  admission: obj({}),
  hostAddress: ({ session }) => Session({ session }),
  methods: {
    asks: method(obj({}), bool()),
    report: method(obj({ prompt: str(), schema: unknown() }), unknown()),
  },
  params: { session: SessionId },
  version: 1,
});
