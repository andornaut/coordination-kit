// The latest session per role.
import { payloadText as text } from "../eventCodec.ts";
import type { ProjectionIndex } from "../projectionIndex.ts";
import type { Projection, StoredEvent } from "../types.ts";

const sessionStarted = (index: ProjectionIndex, event: StoredEvent): void => {
  const p = event.payload;
  const role = text(p, "role");
  index.put("sessions", [role], {
    cwd: text(p, "cwd"),
    harness: text(p, "harness"),
    native_id: text(p, "nativeId"),
    role,
    seq: event.seq,
    started_at: event.at,
    version: text(p, "version"),
  });
};

/** The latest session per role. */
export const SESSIONS_PROJECTION: Projection = {
  apply: { "session.started": sessionStarted },
  tables: ["sessions"],
};
