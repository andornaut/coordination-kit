// Who sends a message: the calling session, also one of another workspace or without a role, or the
// operator.
import type { Io } from "../../core/cli/io.ts";
import { currentWorkspace } from "../../core/cli/root.ts";
import { workspaceRoots } from "../../core/configuration/findWorkspace.ts";
import { type Layout, loadLayout } from "../../core/configuration/layout.ts";
import { registry } from "../../store/context.ts";
import type { Origin } from "../../store/messages/messages.ts";
import { storeSend } from "../../store/messages/service.ts";
import {
  identifyCaller,
  type SessionActor,
  sessionOf,
  withoutSession,
} from "../../store/sessions/identity.ts";
import { systemClock } from "../args.ts";
import { storeContext } from "./context.ts";

/** The layout of each root that can know the caller: its own, the working directory's, any other. */
function* callerLayouts(io: Io, own: Layout | null): Generator<Layout> {
  if (own !== null) {
    yield own;
  }
  const current = () => currentWorkspace({ cwd: io.cwd, env: {} }, undefined).root;
  for (const roots of [current, workspaceRoots]) {
    let paths: string[] = [];
    try {
      paths = [roots() ?? []].flat();
    } catch {
      // A folder or a user configuration that cannot be read names no root.
    }
    for (const path of paths) {
      try {
        yield loadLayout(path);
      } catch {
        // A root that cannot be read does not know the caller.
      }
    }
  }
}

/**
 * The sender of a message, never refused: the operator without a session variable, else the
 * session's role in the root that has it, or a session without a known role when none does, so that
 * the message never reads as the user's.
 */
export function origin(io: Io, own: Layout | null): Origin | "operator" {
  try {
    if (sessionOf(io.env, own ?? undefined) === null) {
      return "operator";
    }
  } catch {
    // Two session variables, or a Vibe session that this root does not have.
  }
  for (const layout of callerLayouts(io, own)) {
    try {
      const actor = identifyCaller(
        registry({ clock: systemClock, env: io.env, layout }),
        io.env,
        layout,
      );
      return {
        address: actor.address!,
        root: layout.root,
        session: (actor as SessionActor).session,
      };
    } catch {
      // The next root may have it.
    }
  }
  return { address: null, root: own?.root ?? null, session: null };
}

/** Whether the sender `from` has a role in the workspace of `layout`, whose sessions it writes as. */
export const isMember = (from: Origin | "operator", { root }: Layout): boolean =>
  from !== "operator" && from.address !== null && from.root === root;

/**
 * Store a message to a session of `root` as the caller, and wake the session. `body` gets whether the
 * session can answer: not to the operator, or to a session without a known role.
 */
export async function sendAsCaller(
  io: Io,
  root: string,
  message: { id: string; session: string; body: (answerable: boolean) => string },
): Promise<void> {
  const context = storeContext(io, root);
  const from = origin(io, context.layout);
  const request = {
    ...message,
    body: message.body(from !== "operator" && from.address !== null),
  };
  await (isMember(from, context.layout)
    ? storeSend(context, request)
    : storeSend({ ...context, env: withoutSession(io.env) }, { ...request, elsewhere: from }));
}
