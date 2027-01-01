// The maker of every name the Coordination Kit plugin declares, and the names that its facets share.
import { method, obj, plugin, Session, SessionId, str, unknown } from "@earendil-works/pi-roam/v1";

export const coordinationKitPlugin = plugin("andornaut.coordination-kit");

/** The worker of SESSION asks the session's model once with PROMPT; the answer has the form of SCHEMA. */
export const Reviewer = coordinationKitPlugin.remote("reviewer", {
  admission: obj({}),
  hostAddress: ({ session }) => Session({ session }),
  methods: { report: method(obj({ prompt: str(), schema: unknown() }), unknown()) },
  params: { session: SessionId },
  version: 1,
});
