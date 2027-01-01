import { MissingPiRoam } from "../../adapters/pi/roam.ts";
import type { RoamRequest } from "../types.ts";

/** A Pi Roam server, and what asks it. */
export function fakePiRoam() {
  let created = 0;
  /** The sessions of the Pi Roam server, whose requests are in `asked`. */
  const roam = {
    asked: [] as RoamRequest[],
    failure: undefined as string | undefined,
    /** The error of each request for Session defaults or a project. */
    refusal: undefined as string | undefined,
    /** Whether the server has the project of the workspace. */
    found: true,
    sessions: new Map<string, { name: string; folder: string; state: string }>(),
  };
  const piRoam = (_server: string, request: RoamRequest): unknown => {
    roam.asked.push(request);
    if (roam.failure !== undefined) {
      throw roam.failure === "missing" ? new MissingPiRoam() : new Error(roam.failure);
    }
    const ok = (reply: object) => ({ ok: true, ...reply });
    if (request.op === "list") {
      const row = (session: string) =>
        roam.sessions.get(session) ?? { name: null, state: "missing" };
      return ok({ sessions: request.sessions.map((session) => ({ session, ...row(session) })) });
    }
    if (request.op === "create") {
      const session = `10000000-0000-4000-8000-000000000${800 + ++created}`;
      roam.sessions.set(session, { name: request.name, folder: request.folder, state: "idle" });
      return ok({ session });
    }
    if (request.op === "defaults" || request.op === "project") {
      return roam.refusal === undefined
        ? ok({ found: roam.found })
        : { ok: false, error: roam.refusal };
    }
    const session = roam.sessions.get(request.session);
    if (!session) {
      return { ok: false, error: "no such session" };
    }
    if (request.op === "name") {
      session.name = request.name;
    } else if (request.op === "move") {
      session.folder = request.folder;
    } else {
      session.state = request.op === "archive" ? "archived" : "idle";
    }
    return ok({});
  };
  return { piRoam, roam };
}
