// Moving a session to another conversation: after a Codex reset, `/new` in Pi and `/clear` in Vibe.
import { realpathSync } from "node:fs";

import { verifyResetThread } from "../../adapters/codex/rebind.ts";
import { readConnection } from "../../adapters/shared/connection.ts";
import type { Frontend } from "../../adapters/shared/process.ts";
import { vibeClears } from "../../adapters/vibe/session.ts";
import { unknownSession } from "../../core/address.ts";
import { workingDirectory } from "../../registry/roleDirectory.ts";
import type { Registry, SessionRecord } from "../../registry/schema.ts";
import { moveSession, sessionNamed, sessionWithConversation } from "../../registry/sessions.ts";
import { registry, type StoreServiceContext, withStore } from "../context.ts";
import type { Store } from "../db.ts";
import { ReasonedStoreError, reasonLine, StoreError } from "../types.ts";
import { identifyCaller, isOperator, type SessionActor, sessionOf } from "./identity.ts";
import { connectCodex } from "./running.ts";
import { recordSession, writeRegistry } from "./sessions.ts";

interface RebindRequest {
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly version: string;
}

/**
 * Whether the rebind `request` asks for is already done: `record`, as `roles` has it, moved from
 * `from` to `to`. A registry changed since `roles` was read is `registry-conflict`, a `to` another
 * session has `caller-bound`, and a session that is not at `from` `rebind-source-mismatch`.
 */
function rebindDone(
  context: StoreServiceContext,
  store: Store,
  registered: Registry,
  record: SessionRecord,
  { from, name, to }: RebindRequest,
): boolean {
  if (registry(context).revision !== registered.revision) {
    throw new StoreError("registry-conflict");
  }
  const other = sessionWithConversation(registered, "codex", to);
  if (other !== undefined && other.name !== name) {
    throw new ReasonedStoreError(
      "caller-bound",
      `session ${other.name} already has the conversation of --to; run session list`,
    );
  }
  const prior = store.event(`session.started:rebind:${to}`);
  const exact =
    prior?.kind === "session.started" &&
    prior.payload.session === name &&
    prior.payload.conversation === to &&
    prior.payload.replaced === from;
  if (
    record.conversation === to &&
    record.codexResetFrom?.at(-1) === from &&
    (prior === undefined || exact)
  ) {
    return true;
  }
  if (record.conversation !== from || prior !== undefined || record.codexResetFrom?.includes(to)) {
    throw new StoreError("rebind-source-mismatch");
  }
  return false;
}

/**
 * Refuse unless Codex shows `to` as the thread a reset of `from` started in the role's directory:
 * `rebind-native-unavailable` when it cannot be asked, else `rebind-thread-unverified`.
 */
async function requireResetThread(
  context: StoreServiceContext,
  address: string,
  from: string,
  to: string,
): Promise<void> {
  let reason: string | null;
  try {
    const root = realpathSync(context.layout.root);
    const cwd = realpathSync(workingDirectory(root, context.layout.config, address));
    const client = await connectCodex(context, 15_000);
    try {
      reason = await verifyResetThread(client, {
        cwd,
        from,
        now: context.clock().getTime(),
        root,
        thread: to,
      });
    } finally {
      client.close();
    }
  } catch {
    throw new StoreError("rebind-native-unavailable");
  }
  if (reason !== null) {
    throw new ReasonedStoreError("rebind-thread-unverified", reason);
  }
}

/**
 * Move a Codex session to the thread that a reset started, after `session observe` saw the reset in
 * its pane.
 */
export async function storeSessionRebind(context: StoreServiceContext, request: RebindRequest) {
  const { from, name, to } = request;
  if (from === to) {
    throw new ReasonedStoreError("conversation-id-invalid", "the two conversations must differ");
  }
  const registered = registry(context);
  const record = sessionNamed(registered, name);
  if (record === undefined) {
    throw new ReasonedStoreError("session-unknown", reasonLine(unknownSession(name)));
  }
  if (record.harness !== "codex") {
    throw new StoreError("rebind-not-codex");
  }
  const caller = identifyCaller(registered, context.env);
  if (
    !isOperator(caller) &&
    ((caller as SessionActor).session !== name ||
      sessionOf(context.env)?.conversation !== record.conversation)
  ) {
    throw new StoreError("owner-mismatch");
  }
  const address = record.address;
  const key = `rebind:${to}`;
  return withStore(context, async (store) => {
    const check = () => rebindDone(context, store, registered, record, request);
    const output = (revision: number, seq: number, duplicate: boolean) => ({
      address,
      bound: !duplicate,
      conversation: to,
      duplicate,
      harness: "codex" as const,
      registry: { revision },
      replaced: { from, revision },
      schema: 2 as const,
      seq,
      session: name,
    });
    const start = () =>
      recordSession(
        store,
        { address, conversation: to },
        { harness: "codex", key, replaced: from, session: name, version: request.version },
      );
    const retrySeq = store.transaction(() => {
      if (!check()) {
        return undefined;
      }
      const prior = store.event(`session.started:${key}`);
      if (prior !== undefined) {
        return prior.seq;
      }
      // Prune keeps the latest start per session, so a later join may replace the reset receipt.
      const latest = store.index.get("sessions", [name]);
      if (latest?.conversation === to) {
        return Number(latest.seq);
      }
      return start().seq;
    });
    if (retrySeq !== undefined) {
      return output(registered.revision, retrySeq, true);
    }
    await requireResetThread(context, address, from, to);
    return store.transaction(() => {
      check();
      const event = start();
      const next = writeRegistry(context, registered, (draft) => {
        moveSession(draft, name, to, { field: "codexResetFrom", from: [from] });
      });
      return output(next.revision, event.seq, false);
    });
  });
}

/** How often a Pi rebind reads the registry again after another writer changed it. */
const REBIND_ATTEMPTS = 5;

/**
 * `wake next --harness pi --conversation TO --from ID...`: after `/new`, move the Pi session
 * to TO. `from` lists the conversations the same Pi process left by `/new` since it started,
 * resumed or forked, oldest first, so a quick second `/new` finds the session also before the first
 * one's client moved it. The session is the one with the latest of them, and its connection file, when
 * there is one, must name the same Pi process generation. A TO that a session has needs nothing. Nor does
 * one that a session left, so a late client never moves a session back, unless `from` has that session's
 * conversation, as after a `/resume` of TO.
 */
export async function storeFrontendRebind(
  context: StoreServiceContext,
  request: {
    readonly from: readonly string[];
    readonly to: string;
    readonly frontend: Pick<Frontend, "pid" | "startTime">;
    readonly version: string;
  },
): Promise<{ readonly session: string } | null> {
  const { from, frontend, to } = request;
  for (let attempt = 1; ; attempt++) {
    const registered = registry(context);
    const pi = registered.sessions.filter(({ harness }) => harness === "pi");
    const index = from.findLastIndex((id) => pi.some((each) => each.conversation === id));
    const left = pi.find(({ clearedFrom }) => clearedFrom?.includes(to) === true);
    if (
      pi.some((each) => each.conversation === to) ||
      (left !== undefined && left.conversation !== from[index])
    ) {
      return null;
    }
    if (index < 0) {
      throw new StoreError("rebind-source-mismatch");
    }
    const record = pi.find((each) => each.conversation === from[index])!;
    // A session that no client found yet, as after a join just before `/new`, has no file.
    const connection = readConnection(context.layout, record.name);
    if (
      typeof connection !== "string" &&
      (connection.client.pid !== frontend.pid || connection.client.startTime !== frontend.startTime)
    ) {
      throw new StoreError("rebind-frontend-mismatch");
    }
    const { address, conversation, name } = record;
    try {
      // eslint-disable-next-line no-await-in-loop
      return await withStore(context, (store) =>
        store.transaction(() => {
          recordSession(
            store,
            { address, conversation: to },
            {
              harness: "pi",
              key: left === undefined ? `rebind:${to}` : `rebind:${to}:${registered.revision}`,
              replaced: conversation,
              session: name,
              version: request.version,
            },
          );
          writeRegistry(context, registered, (draft) => {
            moveSession(draft, name, to, { field: "clearedFrom", from: from.slice(index) });
          });
          return { session: name };
        }),
      );
    } catch (error) {
      if (
        attempt >= REBIND_ATTEMPTS ||
        !(error instanceof StoreError && error.code === "registry-conflict")
      ) {
        throw error;
      }
    }
  }
}

/**
 * Move each of the stopped Vibe sessions `names` to the conversation that the last `/clear` in it
 * started, unless a session has that one; returns whether any moved. While a session runs, its commands have
 * the ID that it started with, so it moves only for its next launch.
 */
export function storeFollowClears(context: StoreServiceContext, names: readonly string[]): boolean {
  const registered = registry(context);
  const moves = registered.sessions
    .filter(({ harness, name }) => harness === "vibe" && names.includes(name))
    .map(({ conversation, name }) => ({
      from: conversation,
      name,
      started: vibeClears(context.env, conversation),
    }))
    .filter(
      ({ started }) =>
        started.length > 0 &&
        sessionWithConversation(registered, "vibe", started.at(-1)!) === undefined,
    );
  if (moves.length > 0) {
    writeRegistry(context, registered, (draft) => {
      for (const { from, name, started } of moves) {
        moveSession(draft, name, started.at(-1)!, {
          field: "clearedFrom",
          from: [from, ...started.slice(0, -1)],
        });
      }
    });
  }
  return moves.length > 0;
}
