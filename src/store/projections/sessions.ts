// The latest start of each session.
import { payloadText as text } from "../eventCodec.ts";
import type { ProjectionIndex } from "../projectionIndex.ts";
import type { Projection, StoredEvent } from "../types.ts";

const sessionStarted = (index: ProjectionIndex, event: StoredEvent): void => {
  const p = event.payload;
  const session = text(p, "session");
  index.put("sessions", [session], {
    conversation: text(p, "conversation"),
    crew: text(p, "crew"),
    cwd: text(p, "cwd"),
    harness: text(p, "harness"),
    seq: event.seq,
    session,
    started_at: event.at,
    version: text(p, "version"),
  });
};

/** The latest start of each session. */
export const SESSIONS_PROJECTION: Projection = {
  apply: { "session.started": sessionStarted },
  tables: ["sessions"],
};
