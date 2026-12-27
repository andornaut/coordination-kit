import { isAbsolute, relative, resolve, sep } from "node:path";

import { isRecord } from "../../core/validate.ts";
import { MissingPiRoam } from "../pi/roam.ts";
import type { RoamRequest } from "../types.ts";

export interface FakePiRoamOptions {
  /** Simulate an older plugin that omits deferred and creates no root metadata. */
  legacy?: boolean;
  /** Override the wire deferred field. Undefined omits it. */
  deferred?: unknown;
  /** Throw an Error with this message for enable only. */
  enableFailure?: string;
  /** Return an enable refusal with this error. */
  enableRefusal?: string;
  /** Resolve a folder to its workspace root for create and move checks. */
  rootOf?: (folder: string) => string | null;
}

export type WireSessionState = "idle" | "working" | "archived";
type Origin = { root: string; project: string };
type ModelChoice = { provider: string; model: string; thinking: string };

const DEFAULT_MODEL: ModelChoice = {
  provider: "synthetic-provider",
  model: "synthetic-model",
  thinking: "medium",
};

const RECOVERY =
  "permanently remove the session, clean registry membership with session remove, then recreate it";

const canonicalRoot = (root: string | null): root is string =>
  root !== null && isAbsolute(root) && resolve(root) === root;

const validModel = (model: unknown): model is ModelChoice | null =>
  model === null ||
  (isRecord(model) &&
    typeof model.provider === "string" &&
    typeof model.model === "string" &&
    typeof model.thinking === "string");

const inside = (root: string, folder: string): boolean => {
  if (!canonicalRoot(root) || !isAbsolute(folder)) {
    return false;
  }
  const rel = relative(root, resolve(folder));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** A Pi Roam server, and what asks it. */
export function fakePiRoam(options: FakePiRoamOptions = {}) {
  let created = 0;
  /** The sessions of the Pi Roam server, whose requests are in `asked`. */
  const roam = {
    asked: [] as RoamRequest[],
    failure: undefined as string | undefined,
    /** The error of each request for Session defaults. */
    refusal: undefined as string | undefined,
    enableFailure: options.enableFailure,
    enableRefusal: options.enableRefusal,
    sessions: new Map<string, { name: string; folder: string; state: WireSessionState }>(),
    /** Every actual creation, independently of metadata validity. */
    origins: new Map<string, Origin>(),
    // Visible metadata is singular here. Caller filtering cannot exclude a hidden second root.
    metadata: new Map<string, unknown>(),
    /** Internal creation state, never included in a list reply. */
    pending: new Set<string>(),
    /** The number of actual Session creations, excluding refused requests. */
    get creations() {
      return created;
    },
  };
  const ok = (reply: object) => ({ ok: true, ...reply });
  const refusal = (error: string) => ({ ok: false, error });
  const validMetadata = (session: string): boolean => {
    const claim: unknown = roam.metadata.get(session);
    const origin = roam.origins.get(session);
    const pending = roam.pending.has(session);
    if (
      !isRecord(claim) ||
      origin === undefined ||
      typeof claim.workspaceRoot !== "string" ||
      !validModel(claim.model) ||
      (pending ? claim.model === null : claim.model !== null)
    ) {
      return false;
    }
    return canonicalRoot(claim.workspaceRoot) && claim.workspaceRoot === origin.root;
  };
  const metadataRefusal = (session: string) => {
    const state = roam.pending.has(session)
      ? "pending"
      : roam.metadata.has(session)
        ? "invalid"
        : "missing";
    return refusal(`session ${session} has ${state} Coordination Kit root metadata; ${RECOVERY}`);
  };
  const rootOf = (folder: string, creatingRoot?: string): string | null => {
    if (options.rootOf !== undefined) {
      return options.rootOf(folder);
    }
    if (creatingRoot !== undefined && inside(creatingRoot, folder)) {
      return creatingRoot;
    }
    let match: string | null = null;
    for (const { root } of roam.origins.values()) {
      if (inside(root, folder) && (match === null || root.length > match.length)) {
        match = root;
      }
    }
    return match;
  };
  const matchingCreateRoot = (folder: string, root: string): boolean => {
    try {
      const found = rootOf(folder, root);
      return canonicalRoot(root) && canonicalRoot(found) && found === root;
    } catch {
      return false;
    }
  };
  const piRoam = (_server: string, request: RoamRequest): unknown => {
    roam.asked.push(request);
    if (roam.failure !== undefined) {
      throw roam.failure === "missing" ? new MissingPiRoam() : new Error(roam.failure);
    }
    if (request.op === "list") {
      for (const session of request.sessions) {
        if (roam.sessions.has(session) && (roam.pending.has(session) || !validMetadata(session))) {
          return metadataRefusal(session);
        }
      }
      const row = (session: string) => {
        const found = roam.sessions.get(session);
        return found === undefined
          ? { name: null, state: "missing" }
          : { name: found.name, state: found.state };
      };
      return ok({ sessions: request.sessions.map((session) => ({ session, ...row(session) })) });
    }
    if (request.op === "create") {
      const root = request.workspaceRoot;
      if (
        !options.legacy &&
        (typeof root !== "string" ||
          !matchingCreateRoot(request.folder, root) ||
          !matchingCreateRoot(request.projectFolder, root))
      ) {
        return refusal(`create folder roots do not match workspaceRoot; ${RECOVERY}`);
      }
      const duplicate = [...roam.sessions].some(([session, row]) => {
        const origin = roam.origins.get(session);
        return (
          row.name === request.name &&
          origin !== undefined &&
          origin.root === (root ?? "") &&
          origin.project === request.project
        );
      });
      if (duplicate) {
        return refusal(`duplicate session name ${request.name} in project ${request.project}`);
      }
      const id = `10000000-0000-4000-8000-000000000${800 + ++created}`;
      roam.sessions.set(id, { name: request.name, folder: request.folder, state: "idle" });
      const origin = { root: root ?? "", project: request.project };
      roam.origins.set(id, origin);
      if (!options.legacy) {
        const model = {
          ...DEFAULT_MODEL,
          ...(request.model === undefined ? {} : { model: request.model }),
          ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
        };
        roam.metadata.set(id, { model, workspaceRoot: root });
        roam.pending.add(id);
      }
      let deferred: unknown = true;
      if (Object.hasOwn(options, "deferred")) {
        deferred = options.deferred;
      }
      if (options.legacy) {
        deferred = undefined;
      }
      return ok(deferred === undefined ? { session: id } : { session: id, deferred });
    }
    if (request.op === "defaults") {
      return roam.refusal === undefined ? ok({}) : { ok: false, error: roam.refusal };
    }
    const session = roam.sessions.get(request.session);
    if (!session) {
      return refusal("no such session");
    }
    if (request.op === "archive") {
      session.state = "archived";
      return ok({});
    }
    if (!validMetadata(request.session)) {
      return metadataRefusal(request.session);
    }
    if (request.op === "enable") {
      if (session.state === "archived") {
        return refusal(`session ${request.session} does not exist or is archived`);
      }
      if (roam.enableRefusal !== undefined) {
        return refusal(roam.enableRefusal);
      }
      if (roam.enableFailure !== undefined) {
        throw new Error(roam.enableFailure);
      }
      roam.metadata.set(request.session, {
        model: null,
        workspaceRoot: roam.origins.get(request.session)!.root,
      });
      roam.pending.delete(request.session);
      return ok({});
    }
    if (roam.pending.has(request.session)) {
      return metadataRefusal(request.session);
    }
    if (request.op === "name") {
      session.name = request.name;
      return ok({});
    }
    if (request.op === "move") {
      let destination: string | null;
      try {
        destination = rootOf(request.folder);
      } catch {
        return refusal(`cross-root move refused; ${RECOVERY}`);
      }
      if (!canonicalRoot(destination) || destination !== roam.origins.get(request.session)!.root) {
        return refusal(`cross-root move refused; ${RECOVERY}`);
      }
      session.folder = request.folder;
      return ok({});
    }
    session.state = "idle";
    return ok({});
  };
  return { piRoam, roam };
}
